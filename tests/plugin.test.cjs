'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { createService } = require('../src/backend.cjs');
const kalman = require('../src/kalman.cjs');
const wickelgren = require('../src/wickelgren.cjs');
const fsrs = require('../src/fsrs.cjs');
const balancer = require('../src/balancer.cjs');
const autoDifficulty = require('../src/auto-difficulty.cjs');
const { openStore } = require('../src/store.cjs');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'asr-test-'));
}

function makeMockCtx(dataDir, graph = { propositions: [], logicalEdges: [], chains: [] }) {
  const handlers = new Map();
  const events = [];
  const cleanups = [];
  const controller = new AbortController();
  return {
    dataDirectory: dataDir,
    directory: dataDir,
    signal: controller.signal,
    learning: {
      graph: () => graph,
    },
    handle(name, fn) {
      handlers.set(name, fn);
      return () => handlers.delete(name);
    },
    events: {
      emit: (topic, data) => events.push({ topic, data }),
      on: () => () => {},
    },
    cleanup: (fn) => cleanups.push(fn),
    _call: (name, input) => handlers.get(name)(input),
    _events: events,
    _dispose: () => {
      controller.abort();
      for (const fn of cleanups) fn();
    },
  };
}

test('Fase 0: 100 interazioni scritte e rilette senza perdita + derivati ricalcolati', () => {
  const dir = makeTempDir();
  const ctx = makeMockCtx(dir);
  const service = createService(ctx);

  const baseMs = Date.UTC(2026, 0, 1, 10, 0, 0);
  for (let i = 0; i < 100; i++) {
    service.handlers.logInteraction({
      item_id: `item_${i % 5}`,
      item_type: ['multiple_choice', 'open_ended', 'cloze', 'matching'][i % 4],
      response_correct: i % 3 !== 0,
      response_rating: i % 3 === 0 ? 0 : 2,
      response_time_ms: 1000 + (i % 7) * 200,
      hint_used: i % 10 === 0,
      timestamp: new Date(baseMs + i * 3600 * 1000).toISOString(),
    });
  }

  const raw = service.store.readInteractions();
  assert.equal(raw.length, 100);

  const recomputed = service.store.recomputeDerivatives(raw);
  assert.equal(recomputed.length, 100);

  const item0 = recomputed.filter((r) => r.item_id === 'item_0');
  assert.equal(item0.length, 20);
  assert.equal(item0[0].delta_t_days, 0);
  assert.equal(item0[0].prior_successes_item, 0);
  assert.ok(item0[1].delta_t_days > 0);
  assert.ok(item0[item0.length - 1].delta_t_first_days > item0[1].delta_t_days);

  ctx._dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Fase 4: EKF riduce la varianza di stima std(S) in modo monotono su osservazioni coerenti', () => {
  let state = kalman.createInitialKalmanState();
  const stds = [state.std_s];

  for (let i = 1; i <= 10; i++) {
    state = kalman.updateKalman(state, {
      delta_t_days: 1 + i * 0.5,
      response_correct: true,
      response_rating: 2,
      response_time_ms: 1200,
      hint_used: false,
    });
    stds.push(state.std_s);
  }

  assert.ok(stds[stds.length - 1] < stds[0], `Expected std to drop: ${stds[0]} -> ${stds[stds.length - 1]}`);
  for (let i = 1; i < stds.length; i++) {
    assert.ok(stds[i] <= stds[i - 1] + 0.005, `Expected near-monotonic drop at step ${i}: ${stds[i - 1]} -> ${stds[i]}`);
  }
});

test('Fase 5: Wickelgren maturo su >= 20 osservazioni ha errore a 7g inferiore a FSRS prior piatto', () => {
  const trueParams = { lambda: 0.94, beta: 0.35, psi: 0.42 };
  const obs = [];
  for (let i = 0; i < 30; i++) {
    const dt = (i % 15) * 2 + 0.5;
    const recall = wickelgren.wickelgrenRecall(dt, trueParams);
    obs.push({
      delta_t_days: dt,
      quality: recall,
      response_correct: recall >= 0.5,
    });
  }

  const fitted = wickelgren.fitWickelgren(obs, wickelgren.DEFAULT_PARAMS, 0.01);
  const target7 = wickelgren.wickelgrenRecall(7, trueParams);
  const wickErr = Math.abs(wickelgren.wickelgrenRecall(7, fitted) - target7);
  const fsrsErr = Math.abs(fsrs.retrievability(2.0, 7) - target7);

  assert.ok(fitted.rmse < 0.05, `Expected low RMSE, got ${fitted.rmse}`);
  assert.ok(wickErr <= fsrsErr + 0.01, `Expected Wickelgren err (${wickErr}) <= FSRS err (${fsrsErr})`);
});

test('Fase 6: item con 5 successi rapidi consecutivi viene marcato overlearned ed escluso dal debito', () => {
  const dir = makeTempDir();
  const ctx = makeMockCtx(dir);
  const service = createService(ctx);

  service.handlers.upsertItem({
    id: 'fast_item',
    item_type: 'multiple_choice',
    prompt: 'Domanda facile',
    answer: 'Risposta',
    proposition_ids: ['n_fast'],
  });

  let lastResult;
  for (let i = 0; i < 6; i++) {
    lastResult = service.handlers.logInteraction({
      item_id: 'fast_item',
      item_type: 'multiple_choice',
      response_correct: true,
      response_rating: 3,
      response_time_ms: 850,
      hint_used: false,
      timestamp: new Date(Date.now() + i * 1000).toISOString(),
    });
  }

  assert.equal(lastResult.overlearned, true);
  assert.equal(lastResult.debt.overlearnedCount, 1);
  assert.equal(lastResult.debt.dueCount, 0);

  ctx._dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Fase 7 & 8.2: bilanciamento formati + prerequisito_pronto dal topic graph', () => {
  const graph = {
    propositions: [{ id: 'n_a' }, { id: 'n_b' }],
    logicalEdges: [{ from: 'n_a', to: 'n_b' }],
  };
  const prereqMap = balancer.buildPrerequisiteMap(graph);
  assert.deepEqual(prereqMap.n_b, ['n_a']);

  const readyHigh = balancer.prerequisiteReadiness({ proposition_ids: ['n_b'] }, prereqMap, { n_a: 0.92 });
  const readyLow = balancer.prerequisiteReadiness({ proposition_ids: ['n_b'] }, prereqMap, { n_a: 0.35 });
  assert.equal(readyHigh, 1.0);
  assert.ok(readyLow < readyHigh);

  const selected = balancer.selectNextDueItem([
    { item: { id: 'mc1', item_type: 'multiple_choice', proposition_ids: ['n_a'] }, currentRecall: 0.6, overdueDays: 1, totalAttempts: 2 },
    { item: { id: 'oe1', item_type: 'open_ended', proposition_ids: ['n_a'] }, currentRecall: 0.6, overdueDays: 1, totalAttempts: 2 },
  ], {
    sessionCounts: { multiple_choice: 4, open_ended: 0, cloze: 0, matching: 0 },
    typeAccuracy: { open_ended: 0.55 },
    prereqMap,
    propositionRecall: { n_a: 0.9 },
  });

  assert.equal(selected.item.id, 'oe1');
});

test('Fase 8 & 9: aggregati annuali < 5% del JSONL equivalente e dashboard < 200ms', () => {
  const dir = makeTempDir();
  const ctx = makeMockCtx(dir);
  const service = createService(ctx);

  const start = Date.UTC(2026, 0, 1, 8, 0, 0);
  for (let i = 0; i < 600; i++) {
    const month = i % 12;
    const day = (i % 27) + 1;
    service.handlers.logInteraction({
      item_id: `it_${i % 15}`,
      item_type: ['multiple_choice', 'open_ended', 'cloze', 'matching'][i % 4],
      response_correct: i % 4 !== 0,
      response_rating: i % 4 === 0 ? 0 : 2,
      response_time_ms: 900 + (i % 10) * 150,
      hint_used: false,
      timestamp: new Date(Date.UTC(2026, month, day, 9, i % 60, 0)).toISOString(),
    });
  }

  service.handlers.runMaintenance({});

  const jsonlBytes = fs.statSync(service.store.paths.interactions).size;
  const yearlyFile = path.join(service.store.paths.yearly, '2026.json');
  assert.ok(fs.existsSync(yearlyFile));
  const yearlyBytes = fs.statSync(yearlyFile).size;
  assert.ok(yearlyBytes < jsonlBytes * 0.05, `Expected yearly (${yearlyBytes}B) < 5% of JSONL (${jsonlBytes}B)`);

  const dash = service.handlers.getDashboard();
  assert.ok(dash.renderTimeMs < 200, `Expected dashboard < 200ms, got ${dash.renderTimeMs}ms`);
  assert.equal(dash.monthlyCount, 12);
  assert.equal(dash.yearlyCount, 1);

  ctx._dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Fase 10: export/import offline preserva hash SHA-256, deduplica e ripristina user_id', () => {
  const dirA = makeTempDir();
  const dirB = makeTempDir();
  const storeA = openStore(dirA);
  const ctxA = makeMockCtx(dirA);
  const serviceA = createService(ctxA);

  const userIdA = storeA.getUserId();
  serviceA.handlers.logInteraction({
    item_id: 'export_it',
    item_type: 'cloze',
    response_correct: true,
    response_rating: 2,
    response_time_ms: 1400,
    hint_used: false,
  });

  const bundle = serviceA.handlers.exportData({ scope: 'all' });
  assert.ok(bundle.integrity_hash);

  // Tamper check
  const bad = JSON.parse(JSON.stringify(bundle));
  bad.payload.user_id = 'tampered';
  const storeB = openStore(dirB);
  assert.throws(() => storeB.importBundle(bad), /hash/i);

  // Valid import into fresh dirB restores user_id and deduplicates on second import
  const r1 = storeB.importBundle(bundle);
  assert.equal(r1.importedInteractions, 1);
  assert.equal(r1.userId, userIdA);

  const r2 = storeB.importBundle(bundle);
  assert.equal(r2.importedInteractions, 0);
  assert.equal(r2.totalInteractions, 1);

  ctxA._dispose();
  fs.rmSync(dirA, { recursive: true, force: true });
  fs.rmSync(dirB, { recursive: true, force: true });
});

test('Auto-difficulty: delta timer (response - expected per type & topic) calcola rating oggettivo senza bias', () => {
  // Fast correct vs slow correct vs wrong vs hint penalty
  const expMc = autoDifficulty.computeExpectedTimeMs({ itemType: 'multiple_choice', propositionIds: ['t1'], promptLength: 40 });
  assert.equal(expMc, 6000);

  const fast = autoDifficulty.computeAutoDifficulty({ responseTimeMs: 2200, expectedTimeMs: expMc, responseCorrect: true, hintCount: 0 });
  assert.equal(fast.rating, 3);
  assert.equal(fast.label, 'easy');
  assert.ok(fast.delta_t_ms < 0);

  const onTime = autoDifficulty.computeAutoDifficulty({ responseTimeMs: 6000, expectedTimeMs: expMc, responseCorrect: true, hintCount: 0 });
  assert.equal(onTime.rating, 2);
  assert.equal(onTime.label, 'good');
  assert.equal(onTime.delta_t_ms, 0);

  const slow = autoDifficulty.computeAutoDifficulty({ responseTimeMs: 10500, expectedTimeMs: expMc, responseCorrect: true, hintCount: 0 });
  assert.equal(slow.rating, 1);
  assert.equal(slow.label, 'hard');
  assert.ok(slow.delta_t_ms > 0);

  const wrong = autoDifficulty.computeAutoDifficulty({ responseTimeMs: 1500, expectedTimeMs: expMc, responseCorrect: false, hintCount: 0 });
  assert.equal(wrong.rating, 0);
  assert.equal(wrong.label, 'again');

  const withHint = autoDifficulty.computeAutoDifficulty({ responseTimeMs: 6000, expectedTimeMs: expMc, responseCorrect: true, hintCount: 1 });
  assert.equal(withHint.rating, 1);

  // Topic history adapts expected time smoothly
  const topicStats = autoDifficulty.buildTopicLatencyStats([
    { item_type: 'multiple_choice', proposition_ids: ['t_slow'], response_correct: true, hint_used: false, response_time_ms: 12000 },
    { item_type: 'multiple_choice', proposition_ids: ['t_slow'], response_correct: true, hint_used: false, response_time_ms: 12500 },
    { item_type: 'multiple_choice', proposition_ids: ['t_slow'], response_correct: true, hint_used: false, response_time_ms: 11800 },
  ]);
  const adapted = autoDifficulty.computeExpectedTimeMs({ itemType: 'multiple_choice', propositionIds: ['t_slow'], promptLength: 40, topicStats });
  assert.ok(adapted > expMc, `Expected adapted (${adapted}) > base (${expMc})`);

  // Backend strictly uses auto-grading when user_answer is provided (ignores manual rating)
  const dir = makeTempDir();
  const ctx = makeMockCtx(dir);
  const service = createService(ctx);
  service.handlers.upsertItem({
    id: 'mc_auto',
    item_type: 'multiple_choice',
    prompt: '2 + 2 = ?',
    answer: '4',
    options: ['3', '4', '5'],
    proposition_ids: ['n_math'],
  });
  const res = service.handlers.logInteraction({
    item_id: 'mc_auto',
    item_type: 'multiple_choice',
    user_answer: '4',
    response_rating: 0, // attempted biased override must be ignored
    response_time_ms: 1800,
    hint_count: 0,
  });
  assert.equal(res.responseCorrect, true);
  assert.equal(res.autoDifficulty.rating, 3);
  assert.equal(res.record.response_rating, 3);
  assert.ok(res.record.delta_t_ms < 0);

  ctx._dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});
