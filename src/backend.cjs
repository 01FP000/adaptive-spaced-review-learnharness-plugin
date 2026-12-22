'use strict';

// LearnHarness Backend Module for Adaptive Spaced Review (Plugin API v1).
// Strictly offline, single-user, zero external backend or network calls.

const { randomUUID } = require('node:crypto');
const { openStore, SCHEMA_VERSION } = require('./store.cjs');
const fsrs = require('./fsrs.cjs');
const kalman = require('./kalman.cjs');
const wickelgren = require('./wickelgren.cjs');
const balancer = require('./balancer.cjs');
const autoDifficulty = require('./auto-difficulty.cjs');

const DAY_MS = 86400000;

function readGraphSafe(ctx) {
  try {
    if (typeof ctx.learning?.graph === 'function') {
      return ctx.learning.graph();
    }
  } catch {
    // Graph may be empty or unavailable in isolated unit tests
  }
  return { propositions: [], logicalEdges: [], chains: [] };
}

function estimateRecallForItem(item, kalmanState, model, nowMs) {
  const lastTs = item.last_reviewed_at ? Date.parse(item.last_reviewed_at) : null;
  if (!lastTs || !Number.isFinite(lastTs)) return 0.5;
  const elapsedDays = Math.max(0, (nowMs - lastTs) / DAY_MS);

  const itemModel = model?.per_item?.[item.id];
  if (kalmanState && kalmanState.n >= 8 && kalmanState.std_s < 0.05 && itemModel) {
    return wickelgren.wickelgrenRecall(elapsedDays, itemModel);
  }
  if (kalmanState && kalmanState.n > 0) {
    return kalman.predictRecall(kalmanState.x, elapsedDays);
  }
  if (item.fsrs && item.fsrs.stability > 0) {
    return fsrs.retrievability(item.fsrs.stability, elapsedDays);
  }
  return wickelgren.wickelgrenRecall(elapsedDays, model?.global_prior || wickelgren.DEFAULT_PARAMS);
}

function getItemParams(item, kalmanState, model) {
  const itemModel = model?.per_item?.[item.id];
  if (itemModel && itemModel.n >= 8) {
    return { lambda: itemModel.lambda, beta: itemModel.beta, psi: itemModel.psi };
  }
  if (kalmanState && kalmanState.n > 0) {
    return {
      lambda: kalmanState.x[1],
      beta: kalmanState.x[2],
      psi: kalmanState.x[3],
    };
  }
  return model?.per_type?.[item.item_type] || model?.global_prior || { ...wickelgren.DEFAULT_PARAMS };
}

function createService(ctx) {
  const store = openStore(ctx.dataDirectory);
  const disposers = [];
  let sessionCounts = {};
  let disposed = false;
  let lastGraphSyncMs = 0;
  let interactionsSinceMaintenance = 0;
  let syncDebounceTimer = null;
  let cachedTopicLatencyStats = null;

  function getTopicLatencyStats() {
    if (!cachedTopicLatencyStats) {
      try {
        cachedTopicLatencyStats = autoDifficulty.buildTopicLatencyStats(store.readInteractions());
      } catch {
        cachedTopicLatencyStats = {};
      }
    }
    return cachedTopicLatencyStats;
  }

  const notify = (topic = 'changed', data) => {
    if (!disposed && !ctx.signal?.aborted && typeof ctx.events?.emit === 'function') {
      ctx.events.emit(topic, data);
    }
  };

  function autoSyncGraph(force = false) {
    const now = Date.now();
    if (!force && now - lastGraphSyncMs < 30_000) return null;
    lastGraphSyncMs = now;
    try {
      return syncGraph();
    } catch {
      return null;
    }
  }

  function autoRunMaintenanceIfNeeded() {
    try {
      const model = store.getModel();
      const interactions = store.readInteractions();
      if (!interactions.length) return;
      const lastTrain = model?.trained_at ? Date.parse(model.trained_at) : 0;
      const isStale = !lastTrain || (Date.now() - lastTrain) > 24 * 60 * 60 * 1000;
      if (isStale) {
        runMaintenance({ pruneOlderThanMonths: 12 });
      }
    } catch {
      // Never block startup on background maintenance
    }
  }

  function getTypeAccuracyFromAggregates() {
    const monthly = store.listMonthlyAggregates();
    const acc = {};
    for (const type of balancer.ITEM_TYPES) {
      let n = 0;
      let okWeighted = 0;
      for (const m of monthly) {
        const entry = m.per_item_type?.[type];
        if (!entry || !entry.n) continue;
        n += entry.n;
        okWeighted += entry.correct_rate * entry.n;
      }
      if (n > 0) acc[type] = okWeighted / n;
    }
    return acc;
  }

  function buildDueCandidates(nowMs = Date.now()) {
    const settings = store.getSettings();
    const itemsDoc = store.getItems();
    const items = Object.values(itemsDoc.items || {});
    const kalmanStates = store.getKalmanStates();
    const model = store.getModel();
    const propRecall = {};
    const propCounts = {};

    const evaluated = items.map((item) => {
      const ks = kalmanStates[item.id] || null;
      const recall = estimateRecallForItem(item, ks, model, nowMs);
      const dueMs = item.due_at ? Date.parse(item.due_at) : 0;
      const isDue = dueMs <= nowMs;
      const overdueDays = dueMs > 0 ? Math.max(0, (nowMs - dueMs) / DAY_MS) : 0;

      // Track average proposition recall for structural prerequisite readiness
      for (const pid of item.proposition_ids || []) {
        propRecall[pid] = (propRecall[pid] || 0) + recall;
        propCounts[pid] = (propCounts[pid] || 0) + 1;
      }

      // Check reactivation if previously marked overlearned
      let effectiveOverlearned = !!item.overlearned;
      if (effectiveOverlearned && recall < settings.reactivationThreshold) {
        effectiveOverlearned = false;
      }

      return {
        item,
        kalman: ks,
        currentRecall: +recall.toFixed(4),
        isDue: isDue && !effectiveOverlearned,
        overlearned: effectiveOverlearned,
        overdueDays: +overdueDays.toFixed(3),
        totalAttempts: item.total_attempts || 0,
        algorithm: kalman.selectAlgorithmPhase(ks, settings),
      };
    });

    for (const pid of Object.keys(propRecall)) {
      propRecall[pid] = propRecall[pid] / propCounts[pid];
    }

    return {
      all: evaluated,
      due: evaluated.filter((e) => e.isDue),
      overlearned: evaluated.filter((e) => e.overlearned),
      propositionRecall: propRecall,
    };
  }

  function getReviewDebt() {
    autoSyncGraph(false);
    const nowMs = Date.now();
    const { all, due, overlearned } = buildDueCandidates(nowMs);
    const dueCount = due.length;
    const estMinutes = Math.ceil(dueCount * 0.45);
    return {
      dueCount,
      totalItems: all.length,
      overlearnedCount: overlearned.length,
      estimatedMinutes: estMinutes,
      popupEnabled: store.getSettings().popupEnabled,
      firstItem: due[0]?.item || null,
      checkedAt: new Date(nowMs).toISOString(),
    };
  }

  function getNextItem(input = {}) {
    if (input?.resetSession) {
      sessionCounts = {};
    }
    const nowMs = Date.now();
    const { due, propositionRecall } = buildDueCandidates(nowMs);
    if (!due.length) {
      return {
        item: null,
        debt: getReviewDebt(),
        sessionCounts: { ...sessionCounts },
      };
    }

    const graph = readGraphSafe(ctx);
    const prereqMap = balancer.buildPrerequisiteMap(graph);
    const typeAccuracy = getTypeAccuracyFromAggregates();

    const chosen = balancer.selectNextDueItem(due, {
      sessionCounts,
      typeAccuracy,
      prereqMap,
      propositionRecall,
    });

    const expectedTimeMs = autoDifficulty.computeExpectedTimeMs({
      itemType: chosen.item.item_type,
      propositionIds: chosen.item.proposition_ids || [],
      promptLength: String(chosen.item.prompt || '').length,
      topicStats: getTopicLatencyStats(),
    });

    return {
      item: chosen.item,
      meta: {
        currentRecall: chosen.currentRecall,
        overdueDays: chosen.overdueDays,
        algorithm: chosen.algorithm,
        kalmanStdS: chosen.kalman?.std_s ?? null,
        kalmanN: chosen.kalman?.n ?? 0,
        expectedTimeMs,
      },
      debt: getReviewDebt(),
      sessionCounts: { ...sessionCounts },
      targetQuotas: balancer.computeTargetQuotas(typeAccuracy),
    };
  }

  function logInteraction(input) {
    store.validateInteractionInput(input);
    const now = new Date();
    const nowMs = now.getTime();
    const timestamp = input.timestamp || now.toISOString();
    const userId = store.getUserId();
    const settings = store.getSettings();

    const itemsDoc = store.getItems();
    let item = itemsDoc.items[input.item_id];
    if (!item) {
      const propIds = store.ensurePropositionsForItem(input.item_id, input.proposition_ids || []);
      item = {
        id: input.item_id,
        item_type: input.item_type,
        prompt: input.prompt || input.item_id,
        answer: input.answer || '',
        proposition_ids: propIds,
        kc_ids: propIds,
        created_at: timestamp,
        updated_at: timestamp,
        total_attempts: 0,
        prior_successes: 0,
        prior_failures: 0,
        consecutive_fast_successes: 0,
        overlearned: false,
        fsrs: fsrs.createSchedule(nowMs),
      };
    }

    const propIds = store.ensurePropositionsForItem(
      item.id,
      Array.isArray(input.proposition_ids) && input.proposition_ids.length
        ? input.proposition_ids
        : item.proposition_ids,
    );
    const kcIds = Array.isArray(input.kc_ids) && input.kc_ids.length ? input.kc_ids : propIds;

    const lastTs = item.last_reviewed_at ? Date.parse(item.last_reviewed_at) : nowMs;
    const firstTs = item.first_reviewed_at ? Date.parse(item.first_reviewed_at) : nowMs;
    const deltaTDays = item.total_attempts > 0 ? Math.max(0, (nowMs - lastTs) / DAY_MS) : 0;
    const deltaTFirstDays = item.total_attempts > 0 ? Math.max(0, (nowMs - firstTs) / DAY_MS) : 0;

    // 0. Objective automatic grading + delta-timer auto-difficulty (no user bias)
    const rtMs = Math.max(100, Number(input.response_time_ms));
    const hintCount = Number.isInteger(input.hint_count) ? input.hint_count : (input.hint_used ? 1 : 0);
    const hasUserAnswer = input.user_answer !== undefined;
    const responseCorrect = hasUserAnswer
      ? autoDifficulty.evaluateResponseCorrectness(item, input.user_answer)
      : !!input.response_correct;

    const expectedTimeMs = autoDifficulty.computeExpectedTimeMs({
      itemType: input.item_type,
      propositionIds: propIds,
      promptLength: String(item.prompt || '').length,
      topicStats: getTopicLatencyStats(),
    });
    const autoDiff = autoDifficulty.computeAutoDifficulty({
      responseTimeMs: rtMs,
      expectedTimeMs,
      responseCorrect,
      hintCount,
    });
    // Always use auto-difficulty rating when user_answer is submitted or no explicit rating is given
    const rating0to3 = (hasUserAnswer || !Number.isInteger(input.response_rating))
      ? autoDiff.rating
      : input.response_rating;

    // 1. Update FSRS-6 fallback schedule
    const nextFsrs = fsrs.rate(item.fsrs, rating0to3, nowMs, {
      targetRetention: settings.targetRetention,
    });

    // 2. Update Extended Kalman Filter (EKF)
    const kalmanStates = store.getKalmanStates();
    const prevKalman = kalmanStates[item.id] || kalman.createInitialKalmanState();
    const nextKalman = kalman.updateKalman(prevKalman, {
      delta_t_days: deltaTDays,
      response_correct: responseCorrect,
      response_rating: rating0to3,
      response_time_ms: rtMs,
      hint_used: hintCount > 0,
      timestamp,
    });
    kalmanStates[item.id] = nextKalman;
    store.saveKalmanStates(kalmanStates);

    // 3. Select active algorithm & compute scheduled interval
    const model = store.getModel();
    const phase = kalman.selectAlgorithmPhase(nextKalman, settings);
    let scheduledIntervalDays = nextFsrs.scheduled_days;
    let sourceAlgorithm = 'fsrs_fallback';

    if (phase === 'wickelgren_v1') {
      const params = getItemParams(item, nextKalman, model);
      scheduledIntervalDays = wickelgren.optimalIntervalDays(params, settings.targetRetention);
      sourceAlgorithm = 'wickelgren_v1';
    } else if (phase === 'hybrid') {
      const kParams = { lambda: nextKalman.x[1], beta: nextKalman.x[2], psi: nextKalman.x[3] };
      const wDays = wickelgren.optimalIntervalDays(kParams, settings.targetRetention);
      scheduledIntervalDays = +(0.5 * wDays + 0.5 * nextFsrs.scheduled_days).toFixed(4);
      sourceAlgorithm = 'wickelgren_v1';
    } else if (phase === 'kalman_v1') {
      // Conservative prior interval while uncertainty is still high
      scheduledIntervalDays = responseCorrect
        ? Math.max(0.5, Math.min(nextFsrs.scheduled_days, nextKalman.x[0] * 0.6))
        : 0.01;
      sourceAlgorithm = 'kalman_v1';
    }

    // 4. Overlearning check (IDEA.md §5)
    const isFastSuccess = responseCorrect && rtMs <= settings.overlearningLatencyMs && hintCount === 0;
    const consecutiveFast = isFastSuccess ? (item.consecutive_fast_successes || 0) + 1 : 0;
    const paramsForGain = getItemParams(item, nextKalman, model);
    const currentRecall = wickelgren.wickelgrenRecall(0.01, paramsForGain);
    const afterReviewRecall = Math.min(1, paramsForGain.lambda);
    const proposedRecallGain = Math.max(0, afterReviewRecall - currentRecall);

    const ol = wickelgren.evaluateOverlearning({
      currentRecall: item.overlearned ? estimateRecallForItem(item, nextKalman, model, nowMs) : currentRecall,
      proposedRecallGain: consecutiveFast >= settings.overlearningConsecutive
        ? Math.min(proposedRecallGain, settings.overlearningEpsilon * 0.5)
        : proposedRecallGain,
      consecutiveFastSuccesses: consecutiveFast,
      itemType: input.item_type,
      kalmanStdS: nextKalman.std_s,
      settings,
      wasOverlearned: !!item.overlearned,
    });

    // 5. Append immutable JSONL record (schema v1.1)
    const record = {
      interaction_id: input.interaction_id || randomUUID(),
      schema_version: SCHEMA_VERSION,
      user_id: userId,
      item_id: item.id,
      item_type: input.item_type,
      proposition_ids: propIds,
      kc_ids: kcIds,
      session_id: input.session_id || 'local-review-session',
      attempt_index: input.attempt_index || 1,
      item_attempt_total: item.total_attempts || 0,
      timestamp,
      client_tz_offset_min: Number.isInteger(input.client_tz_offset_min)
        ? input.client_tz_offset_min
        : now.getTimezoneOffset(),
      response_correct: responseCorrect,
      response_rating: rating0to3,
      response_time_ms: Math.round(rtMs),
      expected_time_ms: autoDiff.expected_time_ms,
      delta_t_ms: autoDiff.delta_t_ms,
      auto_difficulty_score: autoDiff.auto_difficulty_score,
      hint_used: hintCount > 0,
      hint_count: hintCount,
      error_type: undefined,
      delta_t_days: +deltaTDays.toFixed(6),
      delta_t_first_days: +deltaTFirstDays.toFixed(6),
      prior_successes_item: item.prior_successes || 0,
      prior_failures_item: item.prior_failures || 0,
      user_ability_estimate: +(nextKalman.x[1]).toFixed(4),
      item_difficulty_estimate: +(nextFsrs.difficulty || 5).toFixed(4),
      scheduled_interval_days: +scheduledIntervalDays.toFixed(4),
      source_algorithm: sourceAlgorithm,
      server_received_at: new Date().toISOString(),
      is_offline_sync: true,
    };
    store.appendInteraction(record);

    // Update cached topic latency stats incrementally for future delta timers
    if (responseCorrect && hintCount === 0 && rtMs > 0 && rtMs <= 300000) {
      const stats = getTopicLatencyStats();
      for (const pid of propIds) {
        for (const key of [`${pid}::${input.item_type}`, pid]) {
          if (!stats[key]) stats[key] = { latencies: [] };
          if (stats[key].latencies.length < 100) stats[key].latencies.push(rtMs);
        }
      }
    }

    // 6. Update item snapshot
    const dueMs = nowMs + scheduledIntervalDays * DAY_MS;
    itemsDoc.items[item.id] = {
      ...item,
      item_type: input.item_type,
      proposition_ids: propIds,
      kc_ids: kcIds,
      first_reviewed_at: item.first_reviewed_at || timestamp,
      last_reviewed_at: timestamp,
      due_at: new Date(dueMs).toISOString(),
      scheduled_interval_days: +scheduledIntervalDays.toFixed(4),
      source_algorithm: sourceAlgorithm,
      total_attempts: (item.total_attempts || 0) + 1,
      prior_successes: (item.prior_successes || 0) + (responseCorrect ? 1 : 0),
      prior_failures: (item.prior_failures || 0) + (responseCorrect ? 0 : 1),
      consecutive_fast_successes: consecutiveFast,
      overlearned: ol.overlearned,
      overlearned_reason: ol.reason,
      fsrs: nextFsrs,
      updated_at: timestamp,
    };
    store.saveItems(itemsDoc);

    // Track session counts for quota balancing
    sessionCounts[input.item_type] = (sessionCounts[input.item_type] || 0) + 1;

    // Keep only the active month aggregate fresh incrementally
    const period = typeof timestamp === 'string' && timestamp.length >= 7 ? timestamp.slice(0, 7) : new Date().toISOString().slice(0, 7);
    store.rebuildMonthAggregate(period);

    // Automatically retrain & roll up aggregates every 10 interactions
    interactionsSinceMaintenance++;
    if (interactionsSinceMaintenance >= 10) {
      interactionsSinceMaintenance = 0;
      try { runMaintenance({ pruneOlderThanMonths: 12 }); } catch {}
    }

    notify('changed', { type: 'interaction', itemId: item.id });

    return {
      record,
      responseCorrect,
      autoDifficulty: autoDiff,
      scheduledIntervalDays: +scheduledIntervalDays.toFixed(4),
      sourceAlgorithm,
      phase,
      kalman: nextKalman,
      overlearned: ol.overlearned,
      overlearnedReason: ol.reason,
      debt: getReviewDebt(),
    };
  }

  function upsertItem(input) {
    if (!input || typeof input !== 'object') throw new Error('Dati item non validi.');
    const id = (typeof input.id === 'string' && input.id.trim()) ? input.id.trim() : `item_${randomUUID().slice(0, 8)}`;
    const itemType = balancer.ITEM_TYPES.includes(input.item_type) ? input.item_type : 'multiple_choice';
    const prompt = typeof input.prompt === 'string' && input.prompt.trim() ? input.prompt.trim() : null;
    if (!prompt) throw new Error('Il testo della domanda è obbligatorio.');

    const propIds = store.ensurePropositionsForItem(id, input.proposition_ids || []);
    const itemsDoc = store.getItems();
    const existing = itemsDoc.items[id];
    const nowIso = new Date().toISOString();

    itemsDoc.items[id] = {
      id,
      item_type: itemType,
      prompt,
      answer: typeof input.answer === 'string' ? input.answer.trim() : (existing?.answer || ''),
      options: Array.isArray(input.options) ? input.options : (existing?.options || []),
      pairs: Array.isArray(input.pairs) ? input.pairs : (existing?.pairs || []),
      hint: typeof input.hint === 'string' ? input.hint.trim() : (existing?.hint || ''),
      proposition_ids: propIds,
      kc_ids: propIds,
      created_at: existing?.created_at || nowIso,
      updated_at: nowIso,
      due_at: existing?.due_at || nowIso,
      first_reviewed_at: existing?.first_reviewed_at || null,
      last_reviewed_at: existing?.last_reviewed_at || null,
      scheduled_interval_days: existing?.scheduled_interval_days ?? 0,
      source_algorithm: existing?.source_algorithm || 'fsrs_fallback',
      total_attempts: existing?.total_attempts ?? 0,
      prior_successes: existing?.prior_successes ?? 0,
      prior_failures: existing?.prior_failures ?? 0,
      consecutive_fast_successes: existing?.consecutive_fast_successes ?? 0,
      overlearned: existing?.overlearned ?? false,
      fsrs: existing?.fsrs || fsrs.createSchedule(Date.now()),
    };

    store.saveItems(itemsDoc);
    notify('changed', { type: 'item', itemId: id });
    return itemsDoc.items[id];
  }

  function deleteItem(input) {
    const id = input?.id;
    if (!id) throw new Error('id obbligatorio.');
    const itemsDoc = store.getItems();
    if (!itemsDoc.items[id]) return { deleted: false };
    delete itemsDoc.items[id];
    store.saveItems(itemsDoc);
    notify('changed', { type: 'item-deleted', itemId: id });
    return { deleted: true, id };
  }

  function syncGraph() {
    const graph = readGraphSafe(ctx);
    const props = Array.isArray(graph.propositions) ? graph.propositions : [];
    const itemsDoc = store.getItems();
    const existingByProp = new Set();
    for (const item of Object.values(itemsDoc.items || {})) {
      for (const pid of item.proposition_ids || []) existingByProp.add(pid);
    }

    let created = 0;
    const nowIso = new Date().toISOString();
    for (const node of props) {
      if (!node?.id || existingByProp.has(node.id)) continue;
      const itemId = `item_gp_${node.id}`;
      if (itemsDoc.items[itemId]) continue;
      itemsDoc.items[itemId] = {
        id: itemId,
        item_type: created % 4 === 1 ? 'open_ended' : created % 4 === 2 ? 'cloze' : 'multiple_choice',
        prompt: `Spiega o richiama il concetto chiave: **${node.name || node.id}**`,
        answer: node.statement || '',
        options: [],
        pairs: [],
        hint: node.aliases?.length ? `Alias: ${node.aliases.slice(0, 2).join(', ')}` : '',
        proposition_ids: [node.id],
        kc_ids: [node.id],
        created_at: nowIso,
        updated_at: nowIso,
        due_at: nowIso,
        total_attempts: 0,
        prior_successes: 0,
        prior_failures: 0,
        consecutive_fast_successes: 0,
        overlearned: false,
        fsrs: fsrs.createSchedule(Date.now()),
      };
      store.ensurePropositionsForItem(itemId, [node.id]);
      created++;
    }

    if (created > 0) {
      store.saveItems(itemsDoc);
      notify('changed', { type: 'graph-sync', created });
    }

    return {
      graphPropositions: props.length,
      createdItems: created,
      totalItems: Object.keys(itemsDoc.items).length,
    };
  }

  function runMaintenance({ pruneOlderThanMonths = null } = {}) {
    const interactions = store.readInteractions();
    const byType = new Map();
    const byProp = new Map();
    const byItem = new Map();

    for (const r of interactions) {
      const obs = {
        delta_t_days: r.delta_t_days,
        quality: kalman.computeObservationQuality(r),
        response_correct: r.response_correct,
      };
      if (!byType.has(r.item_type)) byType.set(r.item_type, []);
      byType.get(r.item_type).push(obs);

      for (const pid of r.proposition_ids || []) {
        if (!byProp.has(pid)) byProp.set(pid, []);
        byProp.get(pid).push(obs);
      }

      if (!byItem.has(r.item_id)) byItem.set(r.item_id, []);
      byItem.get(r.item_id).push(obs);
    }

    const globalObs = interactions.map((r) => ({
      delta_t_days: r.delta_t_days,
      quality: kalman.computeObservationQuality(r),
      response_correct: r.response_correct,
    }));
    const globalPrior = globalObs.length >= 3
      ? wickelgren.fitWickelgren(globalObs, wickelgren.DEFAULT_PARAMS)
      : { ...wickelgren.DEFAULT_PARAMS, rmse: null, n: globalObs.length };

    const perType = {};
    for (const [type, rows] of byType.entries()) {
      perType[type] = wickelgren.fitWickelgren(rows, globalPrior);
    }

    const perProposition = {};
    for (const [pid, rows] of byProp.entries()) {
      if (rows.length >= 3) {
        perProposition[pid] = wickelgren.fitWickelgren(rows, globalPrior, 0.12);
      }
    }

    const perItem = {};
    for (const [itemId, rows] of byItem.entries()) {
      if (rows.length >= 3) {
        const itemPrior = perProposition[interactions.find((r) => r.item_id === itemId)?.proposition_ids?.[0]] || globalPrior;
        perItem[itemId] = wickelgren.fitWickelgren(rows, itemPrior, 0.10);
      }
    }

    const model = {
      schema_version: '1.0',
      trained_at: new Date().toISOString(),
      global_prior: globalPrior,
      per_type: perType,
      per_proposition: perProposition,
      per_item: perItem,
    };
    store.saveModel(model);

    const aggStats = store.rebuildAggregates({ pruneOlderThanMonths });
    notify('changed', { type: 'maintenance' });
    return { model, aggregates: aggStats };
  }

  /**
   * Dashboard reads ONLY aggregates + compact item/kalman snapshots (never raw JSONL).
   * Target: < 200ms (IDEA.md §9.2 & §12.1).
   */
  function getDashboard() {
    const startMs = Date.now();
    const monthly = store.listMonthlyAggregates();
    const yearly = store.listYearlyAggregates();
    const model = store.getModel();
    const kalmanStates = store.getKalmanStates();
    const settings = store.getSettings();
    const { all, due, overlearned } = buildDueCandidates(startMs);

    // Combine daily series from monthly aggregates for the 7-day moving average
    const dailyRaw = monthly.flatMap((m) => Array.isArray(m.daily) ? m.daily : [])
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(-60);

    const learningCurve = dailyRaw.map((d, i) => {
      const slice = dailyRaw.slice(Math.max(0, i - 6), i + 1);
      const ma7 = slice.reduce((s, x) => s + x.correct_rate, 0) / slice.length;
      return {
        date: d.date,
        n: d.n,
        accuracy: d.correct_rate,
        ma7: +ma7.toFixed(4),
      };
    });

    // Aggregate per item type across all monthly files
    const perType = {};
    for (const type of balancer.ITEM_TYPES) {
      let n = 0;
      let okW = 0;
      let p50W = 0;
      for (const m of monthly) {
        const entry = m.per_item_type?.[type];
        if (!entry || !entry.n) continue;
        n += entry.n;
        okW += entry.correct_rate * entry.n;
        p50W += (entry.latency_ms?.p50 ?? 0) * entry.n;
      }
      perType[type] = {
        n,
        correct_rate: n > 0 ? +(okW / n).toFixed(4) : 0,
        latency_p50_ms: n > 0 ? Math.round(p50W / n) : 0,
      };
    }

    // Aggregate retention at 7/30/90 days
    const retention = {};
    for (const d of ['7', '30', '90']) {
      let w = 0;
      let s = 0;
      for (const m of monthly) {
        if (Number.isFinite(m.retention_by_age_days?.[d]) && m.count > 0) {
          w += m.count;
          s += m.retention_by_age_days[d] * m.count;
        }
      }
      retention[d] = w > 0 ? +(s / w).toFixed(4) : null;
    }

    // Decay trajectories for up to 5 representative items (weakest/active first)
    const trajectories = all
      .slice()
      .sort((a, b) => a.currentRecall - b.currentRecall)
      .slice(0, 5)
      .map((entry) => {
        const params = getItemParams(entry.item, entry.kalman, model);
        const stdS = entry.kalman?.std_s ?? 0.12;
        return {
          itemId: entry.item.id,
          label: entry.item.prompt.replace(/\*\*/g, '').slice(0, 42),
          algorithm: entry.algorithm,
          overlearned: entry.overlearned,
          samples: wickelgren.trajectorySamples(params, stdS),
        };
      });

    const elapsedMs = Date.now() - startMs;

    return {
      generatedAt: new Date(startMs).toISOString(),
      renderTimeMs: elapsedMs,
      totals: {
        items: all.length,
        due: due.length,
        overlearned: overlearned.length,
        overlearningRate: all.length > 0 ? +(overlearned.length / all.length).toFixed(4) : 0,
        estimatedMinutes: Math.ceil(due.length * 0.45),
        dailyCapacity: settings.dailyCapacity,
        interactionsCompressed: monthly.reduce((s, m) => s + (m.count || 0), 0),
        trackedKalmanItems: Object.keys(kalmanStates).length,
      },
      retention,
      learningCurve,
      perType,
      trajectories,
      targetRetention: settings.targetRetention,
      reactivationThreshold: settings.reactivationThreshold,
      monthlyCount: monthly.length,
      yearlyCount: yearly.length,
      modelTrainedAt: model.trained_at,
    };
  }

  function seedDemoItems() {
    const samples = [
      {
        id: 'demo_wickelgren',
        item_type: 'multiple_choice',
        prompt: 'Nella power law di Wickelgren m(t) = λ(1 + βt)^(-ψ), cosa rappresenta ψ?',
        options: ['Il tasso di oblio (forgetting exponent)', 'La latenza di risposta', 'Il numero di tentativi', 'La capacità giornaliera'],
        answer: 'Il tasso di oblio (forgetting exponent)',
        hint: 'È l’esponente negativo applicato al fattore temporale.',
        proposition_ids: ['kc_demo_memory_models'],
      },
      {
        id: 'demo_kalman',
        item_type: 'open_ended',
        prompt: 'Perché si usa un filtro di Kalman esteso (EKF) nella fase di cold start?',
        answer: 'Con pochi dati un Wickelgren a 3 parametri rischia overfitting; l’EKF stima stato latente e covarianza di incertezza esplicita.',
        hint: 'Pensa all’incertezza e al guadagno di Kalman K_k.',
        proposition_ids: ['kc_demo_kalman'],
      },
      {
        id: 'demo_overlearning',
        item_type: 'cloze',
        prompt: 'Quando il miglioramento marginale atteso Δm scende sotto {{c1::2%}} con successi rapidi consecutivi, l’item viene marcato overlearned.',
        answer: '2% (0.02)',
        hint: 'È la soglia ε di default descritta in IDEA.md.',
        proposition_ids: ['kc_demo_overlearning'],
      },
      {
        id: 'demo_matching',
        item_type: 'matching',
        prompt: 'Abbina ciascun parametro al suo significato nel sistema adattivo.',
        pairs: [
          { left: 'λ (lambda)', right: 'Stato di memoria iniziale a t = 0' },
          { left: 'β (beta)', right: 'Parametro di scala temporale' },
          { left: 'P_k', right: 'Covarianza di incertezza EKF' },
        ],
        answer: 'λ=stato iniziale, β=scala temporale, P_k=covarianza EKF',
        hint: 'Controlla la sezione 4 di IDEA.md.',
        proposition_ids: ['kc_demo_memory_models'],
      },
    ];

    const created = samples.map((s) => upsertItem(s));
    return { created: created.length, items: created };
  }

  function getState() {
    const itemsDoc = store.getItems();
    const graph = readGraphSafe(ctx);
    return {
      userId: store.getUserId(),
      settings: store.getSettings(),
      debt: getReviewDebt(),
      items: Object.values(itemsDoc.items || {}),
      graphPropositionsCount: Array.isArray(graph.propositions) ? graph.propositions.length : 0,
      model: store.getModel(),
    };
  }

  // Register RPC handlers
  const handlers = {
    getState: () => getState(),
    getReviewDebt: () => getReviewDebt(),
    getNextItem: (input) => getNextItem(input),
    logInteraction: (input) => logInteraction(input),
    upsertItem: (input) => upsertItem(input),
    deleteItem: (input) => deleteItem(input),
    syncGraph: () => syncGraph(),
    runMaintenance: (input) => runMaintenance(input),
    getDashboard: () => getDashboard(),
    updateSettings: (input) => {
      const next = store.saveSettings(input);
      notify('changed', { type: 'settings' });
      return next;
    },
    exportData: (input) => store.exportBundle(input?.scope || 'all', input?.period || null),
    importData: (input) => {
      const res = store.importBundle(input);
      notify('changed', { type: 'import' });
      return res;
    },
    seedDemoItems: () => seedDemoItems(),
  };

  if (typeof ctx.handle === 'function') {
    for (const [name, fn] of Object.entries(handlers)) {
      const off = ctx.handle(name, (input) => {
        if (disposed || ctx.signal?.aborted) throw new Error('Adaptive Spaced Review is disabled.');
        return fn(input);
      });
      if (typeof off === 'function') disposers.push(off);
    }
  }

  // Automatic startup sync + maintenance (zero manual action required)
  autoSyncGraph(true);
  autoRunMaintenanceIfNeeded();

  // React automatically to host graph/session events (debounced)
  if (typeof ctx.events?.on === 'function') {
    const offEvent = ctx.events.on(() => {
      if (disposed || ctx.signal?.aborted) return;
      if (syncDebounceTimer) clearTimeout(syncDebounceTimer);
      syncDebounceTimer = setTimeout(() => {
        syncDebounceTimer = null;
        if (!disposed && !ctx.signal?.aborted) {
          autoSyncGraph(true);
        }
      }, 2000);
      if (typeof syncDebounceTimer.unref === 'function') syncDebounceTimer.unref();
    });
    if (typeof offEvent === 'function') disposers.push(offEvent);
  }

  // Background maintenance timer (every 6 hours, unref'd so it never holds Node open)
  const timer = setInterval(() => {
    if (disposed || ctx.signal?.aborted) return;
    try {
      autoSyncGraph(true);
      runMaintenance({ pruneOlderThanMonths: 12 });
    } catch {}
  }, 6 * 60 * 60 * 1000);
  if (typeof timer.unref === 'function') timer.unref();

  const cleanup = () => {
    disposed = true;
    clearInterval(timer);
    if (syncDebounceTimer) {
      clearTimeout(syncDebounceTimer);
      syncDebounceTimer = null;
    }
    for (const off of disposers) {
      try { off(); } catch {}
    }
  };
  if (typeof ctx.cleanup === 'function') ctx.cleanup(cleanup);

  return { handlers, store, cleanup };
}

function activate(ctx) {
  const service = createService(ctx);
  return service.cleanup;
}

module.exports = { activate, createService };
