'use strict';

// FSRS-6 fallback scheduler adapted from ts-fsrs 5.2.3 (MIT, Open Spaced Repetition).
// See ../FSRS-LICENSE.txt. No external dependencies.
const W = Object.freeze([
  0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194,
  0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629,
  1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542,
]);
const MINUTE = 60000;
const DAY = 86400000;
const clamp = (v, min, max) => Math.min(Math.max(v, min), max);
const round8 = (v) => +v.toFixed(8);
const DECAY = -W[20];
const FACTOR = round8(Math.exp(Math.pow(DECAY, -1) * Math.log(0.9)) - 1);

function createSchedule(now = Date.now()) {
  return {
    due: now,
    stability: 0,
    difficulty: 0,
    elapsed_days: 0,
    scheduled_days: 0,
    reps: 0,
    lapses: 0,
    learning_steps: 0,
    state: 0,
    last_review: null,
  };
}

function initDifficulty(rating) {
  return round8(W[4] - Math.exp((rating - 1) * W[5]) + 1);
}

function nextDifficulty(difficulty, rating) {
  const delta = round8(-W[6] * (rating - 3) * (10 - difficulty) / 9);
  return clamp(round8(W[7] * initDifficulty(4) + (1 - W[7]) * (difficulty + delta)), 1, 10);
}

function shortStability(stability, rating) {
  const increase = Math.pow(stability, -W[19]) * Math.exp(W[17] * (rating - 3 + W[18]));
  return round8(clamp(stability * (rating >= 3 ? Math.max(increase, 1) : increase), 0.001, 36500));
}

function retrievability(stability, elapsedDays) {
  if (!Number.isFinite(stability) || stability <= 0) return 0;
  const t = Math.max(0, elapsedDays);
  return clamp(Math.pow(1 + FACTOR * t / stability, DECAY), 0, 1);
}

function reviewStability(schedule, rating, elapsed) {
  const { difficulty: d, stability: s } = schedule;
  const r = round8(retrievability(s, elapsed));
  if (rating === 1) {
    const forgotten = round8(clamp(
      W[11] * Math.pow(d, -W[12]) * (Math.pow(s + 1, W[13]) - 1) * Math.exp((1 - r) * W[14]),
      0.001,
      36500,
    ));
    return clamp(round8(s / Math.exp(W[17] * W[18])), 0.001, forgotten);
  }
  const hard = rating === 2 ? W[15] : 1;
  const easy = rating === 4 ? W[16] : 1;
  return round8(clamp(
    s * (1 + Math.exp(W[8]) * (11 - d) * Math.pow(s, -W[9]) * (Math.exp((1 - r) * W[10]) - 1) * hard * easy),
    0.001,
    36500,
  ));
}

function intervalDays(stability, targetRetention = 0.9) {
  const r = clamp(targetRetention, 0.7, 0.98);
  const modifier = (Math.pow(r, 1 / DECAY) - 1) / FACTOR;
  return clamp(Math.round(stability * modifier), 1, 36500);
}

/**
 * rating01to3: 0 Again, 1 Hard, 2 Good, 3 Easy (IDEA.md schema).
 * Internally FSRS uses 1..4.
 */
function rate(schedule, rating0to3, now = Date.now(), options = {}) {
  const targetRetention = options.targetRetention ?? 0.9;
  const fsrsRating = clamp(Math.round(rating0to3) + 1, 1, 4);
  const prev = schedule && Number.isInteger(schedule.state) ? schedule : createSchedule(now);
  const elapsed = prev.state === 0 || prev.last_review == null
    ? 0
    : Math.max(0, (now - prev.last_review) / DAY);

  const next = {
    ...prev,
    elapsed_days: round8(elapsed),
    reps: (prev.reps || 0) + 1,
    last_review: now,
  };

  if (prev.state === 0) {
    next.stability = Math.max(W[fsrsRating - 1], 0.1);
    next.difficulty = clamp(initDifficulty(fsrsRating), 1, 10);
  } else {
    next.difficulty = nextDifficulty(prev.difficulty || 5, fsrsRating);
    next.stability = prev.state === 2
      ? reviewStability(prev, fsrsRating, elapsed)
      : shortStability(Math.max(prev.stability || 0.1, 0.001), fsrsRating);
  }

  if (fsrsRating === 1) {
    if (prev.state === 2) next.lapses = (prev.lapses || 0) + 1;
    next.state = prev.state === 2 ? 3 : 1;
    next.scheduled_days = 0.006944; // ~10 min
    next.due = now + 10 * MINUTE;
  } else {
    const days = intervalDays(next.stability, targetRetention);
    next.state = 2;
    next.scheduled_days = fsrsRating === 2
      ? Math.max(1, Math.round(days * 0.8))
      : fsrsRating === 4
        ? Math.max(days + 1, Math.round(days * 1.3))
        : days;
    next.due = now + next.scheduled_days * DAY;
  }

  return next;
}

module.exports = {
  createSchedule,
  rate,
  retrievability,
  intervalDays,
};
