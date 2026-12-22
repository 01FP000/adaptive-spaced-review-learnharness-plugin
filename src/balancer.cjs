'use strict';

// Question-type balancing & greedy constrained selection (IDEA.md §6 & §8.2).

const ITEM_TYPES = Object.freeze(['multiple_choice', 'open_ended', 'cloze', 'matching']);

const BASE_QUOTAS = Object.freeze({
  multiple_choice: 0.50,
  open_ended: 0.25,
  cloze: 0.15,
  matching: 0.10,
});

const MAX_SESSION_SHARE = 0.60;
const MAX_BOOSTED_QUOTA = 0.40;

/**
 * Dynamically adjusts target quotas based on historical accuracy per item type.
 */
function computeTargetQuotas(typeAccuracy = {}) {
  const quotas = { ...BASE_QUOTAS };
  let boosted = 0;

  for (const type of ITEM_TYPES) {
    const acc = typeAccuracy[type];
    if (typeof acc === 'number' && Number.isFinite(acc) && acc < 0.70) {
      const add = type === 'open_ended' ? 0.05 : 0.04;
      const next = Math.min(MAX_BOOSTED_QUOTA, quotas[type] + add);
      boosted += next - quotas[type];
      quotas[type] = next;
    }
  }

  if (boosted > 0 && quotas.multiple_choice > 0.25) {
    quotas.multiple_choice = Math.max(0.25, quotas.multiple_choice - boosted);
  }

  // Normalize to sum = 1
  const sum = ITEM_TYPES.reduce((s, t) => s + quotas[t], 0);
  const normalized = {};
  for (const t of ITEM_TYPES) normalized[t] = +(quotas[t] / sum).toFixed(4);
  return normalized;
}

/**
 * Builds prerequisite map: propositionId -> [prerequisitePropositionIds]
 * from LearnHarness GraphSnapshot.logicalEdges (or chains).
 */
function buildPrerequisiteMap(graph) {
  const prereqs = new Map();
  if (!graph) return prereqs;

  const edges = Array.isArray(graph.logicalEdges) ? graph.logicalEdges : [];
  for (const edge of edges) {
    if (!edge?.from || !edge?.to || edge.from === edge.to) continue;
    if (!prereqs.has(edge.to)) prereqs.set(edge.to, new Set());
    prereqs.get(edge.to).add(edge.from);
  }

  if (!edges.length && Array.isArray(graph.chains)) {
    for (const chain of graph.chains) {
      if (!chain?.conclusion || !Array.isArray(chain.premises)) continue;
      if (!prereqs.has(chain.conclusion)) prereqs.set(chain.conclusion, new Set());
      for (const p of chain.premises) {
        if (p && p !== chain.conclusion) prereqs.get(chain.conclusion).add(p);
      }
    }
  }

  const result = {};
  for (const [nodeId, set] of prereqs.entries()) {
    result[nodeId] = [...set];
  }
  return result;
}

/**
 * Scores prerequisite readiness (1.0 if all prerequisite propositions have recall > 0.80,
 * reduced proportionally if fragile).
 */
function prerequisiteReadiness(item, prereqMap, propositionRecall = {}) {
  const propIds = Array.isArray(item.proposition_ids) ? item.proposition_ids : [];
  if (!propIds.length) return 1.0;

  let prereqCount = 0;
  let readyCount = 0;
  let minRecall = 1.0;

  for (const pid of propIds) {
    const deps = prereqMap[pid];
    if (!Array.isArray(deps) || !deps.length) continue;
    for (const dep of deps) {
      // Only penalize prerequisites that are tracked by the plugin
      if (!Object.hasOwn(propositionRecall, dep)) continue;
      prereqCount++;
      const r = propositionRecall[dep];
      if (r > 0.80) readyCount++;
      if (r < minRecall) minRecall = r;
    }
  }

  if (prereqCount === 0) return 1.0;
  if (readyCount === prereqCount) return 1.0;
  return Math.max(0.25, 0.35 + 0.65 * minRecall);
}

/**
 * Greedy constrained selector returning the highest-scoring due non-overlearned item
 * without exceeding the 60% per-type session cap (when alternatives exist).
 */
function selectNextDueItem(dueCandidates, {
  sessionCounts = {},
  typeAccuracy = {},
  prereqMap = {},
  propositionRecall = {},
} = {}) {
  if (!Array.isArray(dueCandidates) || !dueCandidates.length) return null;

  const quotas = computeTargetQuotas(typeAccuracy);
  const totalSession = ITEM_TYPES.reduce((s, t) => s + (sessionCounts[t] || 0), 0);

  const scored = dueCandidates.map((cand) => {
    const type = ITEM_TYPES.includes(cand.item.item_type) ? cand.item.item_type : 'multiple_choice';
    const currentShare = totalSession > 0 ? (sessionCounts[type] || 0) / totalSession : 0;
    const quotaGap = Math.max(-0.3, (quotas[type] ?? 0.25) - currentShare);
    const typePriority = 1 + quotaGap * 1.8;

    const urgency = Math.max(0.2, 1.5 - (cand.currentRecall ?? 0.5)) + Math.min(1.5, (cand.overdueDays ?? 0) * 0.15);
    const novelty = cand.totalAttempts === 0 ? 1.25 : 1 / (1 + Math.log1p(cand.totalAttempts) * 0.08);
    const prereqReady = prerequisiteReadiness(cand.item, prereqMap, propositionRecall);

    const score = urgency * typePriority * novelty * prereqReady;
    const exceedsCap = totalSession >= 3 && ((sessionCounts[type] || 0) + 1) / (totalSession + 1) > MAX_SESSION_SHARE;

    return { cand, score, exceedsCap, type, prereqReady };
  });

  scored.sort((a, b) => b.score - a.score);
  const withinCap = scored.find((entry) => !entry.exceedsCap);
  return (withinCap || scored[0]).cand;
}

module.exports = {
  ITEM_TYPES,
  BASE_QUOTAS,
  MAX_SESSION_SHARE,
  computeTargetQuotas,
  buildPrerequisiteMap,
  prerequisiteReadiness,
  selectNextDueItem,
};
