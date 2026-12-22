'use strict';

// Offline single-user persistence strictly inside ctx.dataDirectory (IDEA.md §2, §3, §10, §11).

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { ITEM_TYPES } = require('./balancer.cjs');
const { buildMonthlyAggregate, buildYearlyAggregate } = require('./aggregates.cjs');
const { DEFAULT_PARAMS } = require('./wickelgren.cjs');

const SCHEMA_VERSION = '1.1';
const DAY_MS = 86400000;

const DEFAULT_SETTINGS = Object.freeze({
  targetRetention: 0.90,
  overlearningEpsilon: 0.02,
  overlearningConsecutive: 5,
  overlearningLatencyMs: 1500,
  reactivationThreshold: 0.70,
  popupEnabled: true,
  kalmanTransitionN: 3,
  wickelgrenMatureN: 8,
  kalmanStdThreshold: 0.10,
  wickelgrenStdThreshold: 0.05,
  dailyCapacity: 40,
});

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function sha256(str) {
  return createHash('sha256').update(str, 'utf8').digest('hex');
}

function validateInteractionInput(input) {
  if (!input || typeof input !== 'object') throw new Error('Payload interazione non valido.');
  if (typeof input.item_id !== 'string' || !input.item_id.trim()) throw new Error('item_id obbligatorio.');
  if (!ITEM_TYPES.includes(input.item_type)) {
    throw new Error(`item_type non valido: ${input.item_type}. Atteso uno di: ${ITEM_TYPES.join(', ')}`);
  }
  if (typeof input.response_correct !== 'boolean' && input.user_answer === undefined) {
    throw new Error('response_correct o user_answer obbligatorio.');
  }
  const rt = Number(input.response_time_ms);
  if (!Number.isFinite(rt) || rt <= 0) throw new Error('response_time_ms deve essere > 0.');
  if (input.response_rating !== undefined && input.response_rating !== null) {
    if (!Number.isInteger(input.response_rating) || input.response_rating < 0 || input.response_rating > 3) {
      throw new Error('response_rating deve essere un intero 0–3.');
    }
  }
  if (input.error_type !== undefined && input.error_type !== null && input.error_type !== '') {
    if (!['slip', 'guess', 'conceptual'].includes(input.error_type)) {
      throw new Error('error_type deve essere slip, guess o conceptual.');
    }
  }
  if (input.attempt_index !== undefined && (!Number.isInteger(input.attempt_index) || input.attempt_index < 1)) {
    throw new Error('attempt_index deve essere >= 1.');
  }
  return true;
}

/**
 * Recomputes derived fields (delta_t_days, delta_t_first_days, prior_*, item_attempt_total)
 * deterministically from the sorted log per (user_id, item_id, timestamp).
 */
function recomputeDerivatives(records) {
  const sorted = records.slice().sort((a, b) => {
    const ta = Date.parse(a.timestamp) || 0;
    const tb = Date.parse(b.timestamp) || 0;
    return ta - tb;
  });

  const itemStats = new Map();
  const kcStats = new Map();

  return sorted.map((r) => {
    const key = `${r.user_id}::${r.item_id}`;
    const ts = Date.parse(r.timestamp) || 0;
    const prev = itemStats.get(key) || {
      firstTs: ts,
      lastTs: ts,
      total: 0,
      ok: 0,
      fail: 0,
    };

    const deltaTDays = prev.total === 0 ? 0 : Math.max(0, (ts - prev.lastTs) / DAY_MS);
    const deltaTFirstDays = prev.total === 0 ? 0 : Math.max(0, (ts - prev.firstTs) / DAY_MS);

    const priorSuccessesKc = {};
    const priorFailuresKc = {};
    const kcs = Array.isArray(r.kc_ids) ? r.kc_ids : [];
    for (const kc of kcs) {
      const st = kcStats.get(kc) || { ok: 0, fail: 0 };
      priorSuccessesKc[kc] = st.ok;
      priorFailuresKc[kc] = st.fail;
    }

    const enriched = {
      ...r,
      item_attempt_total: prev.total,
      delta_t_days: +deltaTDays.toFixed(6),
      delta_t_first_days: +deltaTFirstDays.toFixed(6),
      prior_successes_item: prev.ok,
      prior_failures_item: prev.fail,
      prior_successes_kc: priorSuccessesKc,
      prior_failures_kc: priorFailuresKc,
    };

    // Update running counters after snapshot
    itemStats.set(key, {
      firstTs: prev.firstTs,
      lastTs: ts,
      total: prev.total + 1,
      ok: prev.ok + (r.response_correct ? 1 : 0),
      fail: prev.fail + (r.response_correct ? 0 : 1),
    });

    for (const kc of kcs) {
      const st = kcStats.get(kc) || { ok: 0, fail: 0 };
      kcStats.set(kc, {
        ok: st.ok + (r.response_correct ? 1 : 0),
        fail: st.fail + (r.response_correct ? 0 : 1),
      });
    }

    return enriched;
  });
}

function openStore(dataDirectory) {
  ensureDir(dataDirectory);
  const paths = {
    identity: path.join(dataDirectory, 'identity.json'),
    interactions: path.join(dataDirectory, 'interactions.jsonl'),
    items: path.join(dataDirectory, 'items.json'),
    itemPropMap: path.join(dataDirectory, 'item_proposition_map.json'),
    kalman: path.join(dataDirectory, 'kalman_state.json'),
    model: path.join(dataDirectory, 'model.json'),
    settings: path.join(dataDirectory, 'settings.json'),
    backups: path.join(dataDirectory, 'backups'),
    monthly: path.join(dataDirectory, 'aggregates', 'monthly'),
    yearly: path.join(dataDirectory, 'aggregates', 'yearly'),
  };
  ensureDir(paths.backups);
  ensureDir(paths.monthly);
  ensureDir(paths.yearly);

  function getUserId() {
    const idDoc = readJson(paths.identity, null);
    if (idDoc && typeof idDoc.user_id === 'string' && idDoc.user_id.trim()) {
      return idDoc.user_id;
    }
    const created = {
      user_id: `u_${randomUUID()}`,
      created_at: new Date().toISOString(),
    };
    writeJsonAtomic(paths.identity, created);
    return created.user_id;
  }

  function restoreUserIdIfMissing(userId) {
    if (!userId || typeof userId !== 'string') return;
    const existing = readJson(paths.identity, null);
    if (!existing || !existing.user_id) {
      writeJsonAtomic(paths.identity, { user_id: userId, restored_at: new Date().toISOString() });
    }
  }

  function getSettings() {
    return { ...DEFAULT_SETTINGS, ...(readJson(paths.settings, {}) || {}) };
  }

  function saveSettings(patch) {
    const next = { ...getSettings() };
    const allowed = Object.keys(DEFAULT_SETTINGS);
    for (const key of Object.keys(patch || {})) {
      if (!allowed.includes(key)) continue;
      next[key] = patch[key];
    }
    if (next.targetRetention < 0.7 || next.targetRetention > 0.97) {
      throw new Error('targetRetention deve essere compreso tra 0.70 e 0.97.');
    }
    if (next.overlearningEpsilon < 0.001 || next.overlearningEpsilon > 0.2) {
      throw new Error('overlearningEpsilon deve essere compreso tra 0.001 e 0.20.');
    }
    if (next.reactivationThreshold < 0.4 || next.reactivationThreshold > 0.9) {
      throw new Error('reactivationThreshold deve essere compreso tra 0.40 e 0.90.');
    }
    writeJsonAtomic(paths.settings, next);
    return next;
  }

  function readInteractions() {
    if (!fs.existsSync(paths.interactions)) return [];
    const content = fs.readFileSync(paths.interactions, 'utf8');
    const out = [];
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        out.push(JSON.parse(trimmed));
      } catch {
        // Ignore malformed trailing line gracefully
      }
    }
    return out;
  }

  function appendInteraction(record) {
    ensureDir(path.dirname(paths.interactions));
    fs.appendFileSync(paths.interactions, `${JSON.stringify(record)}\n`, 'utf8');
    return record;
  }

  function writeAllInteractions(records) {
    ensureDir(path.dirname(paths.interactions));
    const tmp = `${paths.interactions}.${process.pid}.${Date.now()}.tmp`;
    const body = records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : '');
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, paths.interactions);
  }

  function getItems() {
    return readJson(paths.items, { items: {} });
  }

  function saveItems(doc) {
    writeJsonAtomic(paths.items, doc);
    return doc;
  }

  function getItemPropositionMap() {
    return readJson(paths.itemPropMap, {});
  }

  function saveItemPropositionMap(map) {
    writeJsonAtomic(paths.itemPropMap, map);
    return map;
  }

  function ensurePropositionsForItem(itemId, explicitIds = []) {
    const map = getItemPropositionMap();
    const cleaned = (Array.isArray(explicitIds) ? explicitIds : []).filter((s) => typeof s === 'string' && s.trim());
    if (cleaned.length) {
      map[itemId] = [...new Set(cleaned)];
      saveItemPropositionMap(map);
      return map[itemId];
    }
    if (Array.isArray(map[itemId]) && map[itemId].length) {
      return map[itemId];
    }
    // Stable plugin-local node ID when item has no graph proposition (IDEA.md §3.2 / §8.1)
    const localId = `kc_local_${sha256(itemId).slice(0, 12)}`;
    map[itemId] = [localId];
    saveItemPropositionMap(map);
    return map[itemId];
  }

  function getKalmanStates() {
    return readJson(paths.kalman, {});
  }

  function saveKalmanStates(states) {
    writeJsonAtomic(paths.kalman, states);
    return states;
  }

  function getModel() {
    return readJson(paths.model, {
      schema_version: '1.0',
      trained_at: null,
      global_prior: { ...DEFAULT_PARAMS },
      per_type: {},
      per_proposition: {},
      per_item: {},
    });
  }

  function saveModel(model) {
    // Keep up to 3 backups of previous model.json (IDEA.md §10.5)
    if (fs.existsSync(paths.model)) {
      const backupName = `model-${Date.now()}.json`;
      fs.copyFileSync(paths.model, path.join(paths.backups, backupName));
      const files = fs.readdirSync(paths.backups)
        .filter((f) => f.startsWith('model-') && f.endsWith('.json'))
        .sort();
      while (files.length > 3) {
        const oldest = files.shift();
        try { fs.unlinkSync(path.join(paths.backups, oldest)); } catch {}
      }
    }
    writeJsonAtomic(paths.model, model);
    return model;
  }

  function listMonthlyAggregates() {
    if (!fs.existsSync(paths.monthly)) return [];
    return fs.readdirSync(paths.monthly)
      .filter((f) => /^\d{4}-\d{2}\.json$/.test(f))
      .sort()
      .map((f) => readJson(path.join(paths.monthly, f), null))
      .filter(Boolean);
  }

  function listYearlyAggregates() {
    if (!fs.existsSync(paths.yearly)) return [];
    return fs.readdirSync(paths.yearly)
      .filter((f) => /^\d{4}\.json$/.test(f))
      .sort()
      .map((f) => readJson(path.join(paths.yearly, f), null))
      .filter(Boolean);
  }

  function rebuildMonthAggregate(period) {
    const interactions = readInteractions();
    const rows = interactions.filter((r) => typeof r.timestamp === 'string' && r.timestamp.startsWith(period));
    const itemsDoc = getItems();
    const allItems = Object.values(itemsDoc.items || {});
    const overlearnedCount = allItems.filter((it) => it.overlearned).length;
    const overlearningRate = allItems.length > 0 ? overlearnedCount / allItems.length : 0;
    const kalmanStates = getKalmanStates();
    const agg = buildMonthlyAggregate(period, rows, { overlearningRate, kalmanStates });
    writeJsonAtomic(path.join(paths.monthly, `${period}.json`), agg);
    return agg;
  }

  function rebuildAggregates({ pruneOlderThanMonths = null } = {}) {
    const interactions = readInteractions();
    const itemsDoc = getItems();
    const allItems = Object.values(itemsDoc.items || {});
    const overlearnedCount = allItems.filter((it) => it.overlearned).length;
    const overlearningRate = allItems.length > 0 ? overlearnedCount / allItems.length : 0;
    const kalmanStates = getKalmanStates();

    const byMonth = new Map();
    for (const r of interactions) {
      const period = typeof r.timestamp === 'string' && r.timestamp.length >= 7
        ? r.timestamp.slice(0, 7)
        : new Date().toISOString().slice(0, 7);
      if (!byMonth.has(period)) byMonth.set(period, []);
      byMonth.get(period).push(r);
    }

    for (const [period, rows] of byMonth.entries()) {
      const agg = buildMonthlyAggregate(period, rows, { overlearningRate, kalmanStates });
      writeJsonAtomic(path.join(paths.monthly, `${period}.json`), agg);
    }

    const monthlyAll = listMonthlyAggregates();
    const years = [...new Set(monthlyAll.map((m) => m.period.slice(0, 4)))].sort();
    for (const year of years) {
      const yAgg = buildYearlyAggregate(year, monthlyAll);
      writeJsonAtomic(path.join(paths.yearly, `${year}.json`), yAgg);
    }

    let prunedCount = 0;
    if (Number.isInteger(pruneOlderThanMonths) && pruneOlderThanMonths > 0) {
      const cutoff = Date.now() - pruneOlderThanMonths * 30.4375 * DAY_MS;
      const kept = interactions.filter((r) => (Date.parse(r.timestamp) || 0) >= cutoff);
      prunedCount = interactions.length - kept.length;
      if (prunedCount > 0) writeAllInteractions(kept);
    }

    return {
      monthlyCount: monthlyAll.length,
      yearlyCount: years.length,
      prunedCount,
    };
  }

  function exportBundle(scope = 'all', periodFilter = null) {
    const interactions = readInteractions();
    let filtered = interactions;
    if (scope === 'year') {
      const yr = periodFilter || new Date().toISOString().slice(0, 4);
      filtered = interactions.filter((r) => typeof r.timestamp === 'string' && r.timestamp.startsWith(yr));
    } else if (scope === 'month') {
      const mo = periodFilter || new Date().toISOString().slice(0, 7);
      filtered = interactions.filter((r) => typeof r.timestamp === 'string' && r.timestamp.startsWith(mo));
    }

    const payload = {
      user_id: getUserId(),
      scope,
      interactions: filtered,
      items: getItems(),
      item_proposition_map: getItemPropositionMap(),
      kalman_state: getKalmanStates(),
      model: getModel(),
      settings: getSettings(),
      aggregates: scope === 'all' ? {
        monthly: listMonthlyAggregates(),
        yearly: listYearlyAggregates(),
      } : undefined,
    };

    const integrity_hash = sha256(JSON.stringify(payload));
    return {
      schema_version: SCHEMA_VERSION,
      exported_at: new Date().toISOString(),
      integrity_hash,
      payload,
    };
  }

  function importBundle(bundle) {
    if (!bundle || typeof bundle !== 'object') throw new Error('File di export non valido.');
    if (bundle.schema_version !== SCHEMA_VERSION && bundle.schema_version !== '1.0') {
      throw new Error(`schema_version non supportata: ${bundle.schema_version}`);
    }
    if (!bundle.payload || typeof bundle.payload !== 'object') {
      throw new Error('Manca il payload nel file di export.');
    }
    const expectedHash = sha256(JSON.stringify(bundle.payload));
    if (bundle.integrity_hash && bundle.integrity_hash !== expectedHash) {
      throw new Error('Verifica hash di integrità fallita: file corrotto o modificato.');
    }

    const p = bundle.payload;
    restoreUserIdIfMissing(p.user_id);

    // Deduplicate interactions by interaction_id and append
    const existing = readInteractions();
    const seen = new Set(existing.map((r) => r.interaction_id));
    let importedCount = 0;
    const merged = existing.slice();
    for (const row of Array.isArray(p.interactions) ? p.interactions : []) {
      if (!row?.interaction_id || seen.has(row.interaction_id)) continue;
      seen.add(row.interaction_id);
      merged.push(row);
      importedCount++;
    }
    if (importedCount > 0) {
      writeAllInteractions(recomputeDerivatives(merged));
    }

    // Merge items (keep newer updated_at if present)
    if (p.items && typeof p.items.items === 'object') {
      const curItems = getItems();
      for (const [id, item] of Object.entries(p.items.items)) {
        if (!curItems.items[id] || (item.updated_at || '') > (curItems.items[id].updated_at || '')) {
          curItems.items[id] = item;
        }
      }
      saveItems(curItems);
    }

    // Merge item_proposition_map
    if (p.item_proposition_map && typeof p.item_proposition_map === 'object') {
      const curMap = getItemPropositionMap();
      saveItemPropositionMap({ ...p.item_proposition_map, ...curMap });
    }

    // Choose newest model by trained_at
    if (p.model && typeof p.model === 'object') {
      const curModel = getModel();
      const curTime = curModel.trained_at ? Date.parse(curModel.trained_at) : 0;
      const incTime = p.model.trained_at ? Date.parse(p.model.trained_at) : 0;
      if (incTime > curTime) {
        saveModel(p.model);
      }
    }

    // Merge Kalman states where missing or more observations
    if (p.kalman_state && typeof p.kalman_state === 'object') {
      const curK = getKalmanStates();
      for (const [id, ks] of Object.entries(p.kalman_state)) {
        if (!curK[id] || (ks.n || 0) > (curK[id].n || 0)) {
          curK[id] = ks;
        }
      }
      saveKalmanStates(curK);
    }

    rebuildAggregates();

    return {
      importedInteractions: importedCount,
      totalInteractions: merged.length,
      userId: getUserId(),
    };
  }

  return {
    paths,
    getUserId,
    getSettings,
    saveSettings,
    readInteractions,
    appendInteraction,
    writeAllInteractions,
    recomputeDerivatives,
    validateInteractionInput,
    getItems,
    saveItems,
    getItemPropositionMap,
    saveItemPropositionMap,
    ensurePropositionsForItem,
    getKalmanStates,
    saveKalmanStates,
    getModel,
    saveModel,
    listMonthlyAggregates,
    listYearlyAggregates,
    rebuildMonthAggregate,
    rebuildAggregates,
    exportBundle,
    importBundle,
  };
}

module.exports = {
  SCHEMA_VERSION,
  DEFAULT_SETTINGS,
  validateInteractionInput,
  recomputeDerivatives,
  openStore,
};
