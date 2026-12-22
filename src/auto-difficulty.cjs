'use strict';

// Automatic bias-free difficulty / rating calculation from a delta timer:
//   delta_t_ms = response_time_ms - expected_time_ms
// where expected_time_ms is associated with the question type, topic (proposition),
// and prompt reading length. Users cannot self-rate or inject subjective bias.

const BASE_EXPECTED_TIME_MS = Object.freeze({
  multiple_choice: 6000,
  cloze: 10000,
  matching: 15000,
  open_ended: 25000,
});

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

function normalizeText(value) {
  return String(value ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Compute expected response time (ms) for a question type + topic (propositionIds).
 * Uses empirical-Bayes shrinkage toward the question type baseline as topic samples accumulate.
 */
function computeExpectedTimeMs({
  itemType = 'open_ended',
  propositionIds = [],
  promptLength = 0,
  topicStats = {},
} = {}) {
  const baseMs = BASE_EXPECTED_TIME_MS[itemType] || BASE_EXPECTED_TIME_MS.open_ended;
  const extraReadMs = promptLength > 80
    ? Math.min(8000, Math.round((promptLength - 80) * 25))
    : 0;
  const typeBaseline = baseMs + extraReadMs;

  const samples = [];
  for (const pid of propositionIds || []) {
    const entry = topicStats[`${pid}::${itemType}`] || topicStats[pid];
    if (entry && Array.isArray(entry.latencies) && entry.latencies.length) {
      samples.push(...entry.latencies);
    }
  }

  if (!samples.length) {
    return typeBaseline;
  }

  const med = median(samples);
  const clampedTopicMs = clamp(med, typeBaseline * 0.4, typeBaseline * 2.5);
  // Smooth blend: 0 -> typeBaseline, >=10 samples -> 70% topic baseline / 30% type baseline
  const weight = Math.min(0.7, samples.length / 10);
  return Math.round((1 - weight) * typeBaseline + weight * clampedTopicMs);
}

/**
 * Build a lookup of correct, hint-free historical latencies by `propositionId::itemType`
 * and `propositionId` from JSONL interactions.
 */
function buildTopicLatencyStats(interactions = []) {
  const stats = {};
  const add = (key, ms) => {
    if (!stats[key]) stats[key] = { latencies: [] };
    if (stats[key].latencies.length < 100) stats[key].latencies.push(ms);
  };

  for (const row of interactions) {
    if (!row || !row.response_correct || row.hint_used) continue;
    const ms = Number(row.response_time_ms);
    if (!Number.isFinite(ms) || ms <= 0 || ms > 300000) continue;
    const type = row.item_type || 'open_ended';
    for (const pid of row.proposition_ids || []) {
      add(`${pid}::${type}`, ms);
      add(pid, ms);
    }
  }
  return stats;
}

/**
 * Automatically grade correctness from the user's answer (no self-rating bias).
 */
function evaluateResponseCorrectness(item, userAnswer) {
  if (!item) return false;

  if (item.item_type === 'multiple_choice') {
    if (typeof userAnswer !== 'string' || !userAnswer.trim()) return false;
    return normalizeText(userAnswer) === normalizeText(item.answer);
  }

  if (item.item_type === 'cloze') {
    const guess = normalizeText(userAnswer);
    if (!guess) return false;
    const expectedRaw = item.answer || (() => {
      const m = String(item.prompt || '').match(/\{\{c\d+::([^}]+)\}\}/);
      return m ? m[1] : '';
    })();
    const expected = normalizeText(expectedRaw);
    if (!expected) return true;
    return guess === expected || guess.includes(expected) || expected.includes(guess);
  }

  if (item.item_type === 'matching') {
    const pairs = Array.isArray(item.pairs) ? item.pairs : [];
    if (!pairs.length || !userAnswer || typeof userAnswer !== 'object') return false;
    let correctCount = 0;
    for (let i = 0; i < pairs.length; i++) {
      const picked = userAnswer[i] ?? userAnswer[String(i)];
      if (normalizeText(picked) === normalizeText(pairs[i].right)) {
        correctCount++;
      }
    }
    return correctCount === pairs.length;
  }

  // open_ended: objective token-overlap against expected answer
  const guessTokens = new Set(normalizeText(userAnswer).split(' ').filter((w) => w.length >= 3));
  const refTokens = new Set(normalizeText(item.answer).split(' ').filter((w) => w.length >= 3));
  if (!guessTokens.size) return false;
  if (!refTokens.size) return true;
  let overlap = 0;
  for (const tok of refTokens) {
    if (guessTokens.has(tok)) overlap++;
  }
  const recall = overlap / refTokens.size;
  return recall >= 0.45;
}

/**
 * Pass deltaT = response_time_ms - expected_time_ms through a smooth bounded formula
 * to derive an objective difficulty/rating in [0, 3] with zero user opinion.
 *
 *   z = (response_time_ms - expected_time_ms) / max(1000, expected_time_ms)
 *   score = clamp(2.0 - 1.15 * tanh(1.35 * z) - hintPenalty, 1.0, 3.0)   (if correct)
 *   score = 0.0                                                             (if incorrect)
 */
function computeAutoDifficulty({
  responseTimeMs,
  expectedTimeMs,
  responseCorrect,
  hintCount = 0,
} = {}) {
  const rt = Math.max(100, Number(responseTimeMs) || 1000);
  const exp = Math.max(1000, Number(expectedTimeMs) || 10000);
  const deltaTMs = Math.round(rt - exp);
  const deltaRatio = deltaTMs / exp;

  if (!responseCorrect) {
    return {
      expected_time_ms: Math.round(exp),
      delta_t_ms: deltaTMs,
      delta_ratio: +deltaRatio.toFixed(4),
      auto_difficulty_score: 0,
      rating: 0,
      label: 'again',
    };
  }

  const speedFactor = -Math.tanh(deltaRatio * 1.35);
  const hints = Math.max(0, Number(hintCount) || 0);
  const hintPenalty = hints > 0 ? Math.min(1.0, 0.55 + 0.2 * (hints - 1)) : 0;
  const score = clamp(2.0 + speedFactor * 1.15 - hintPenalty, 1.0, 3.0);

  let rating = 2;
  let label = 'good';
  if (score >= 2.55) {
    rating = 3;
    label = 'easy';
  } else if (score < 1.5) {
    rating = 1;
    label = 'hard';
  }

  return {
    expected_time_ms: Math.round(exp),
    delta_t_ms: deltaTMs,
    delta_ratio: +deltaRatio.toFixed(4),
    auto_difficulty_score: +score.toFixed(4),
    rating,
    label,
  };
}

module.exports = {
  BASE_EXPECTED_TIME_MS,
  computeExpectedTimeMs,
  buildTopicLatencyStats,
  evaluateResponseCorrectness,
  computeAutoDifficulty,
};
