'use strict';

// Monthly and yearly distribution compression (IDEA.md §10).
// Keeps ~15 summary values per group instead of raw JSONL rows.

const { ITEM_TYPES } = require('./balancer.cjs');

const AGE_BUCKETS = Object.freeze([1, 3, 7, 14, 30, 90]);

function quantile(sorted, q) {
  if (!sorted.length) return 0;
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function summarizeValues(values) {
  if (!values.length) {
    return { p10: 0, p25: 0, p50: 0, p75: 0, p90: 0, mean: 0, std: 0 };
  }
  const sorted = values.slice().sort((a, b) => a - b);
  const mean = sorted.reduce((s, v) => s + v, 0) / sorted.length;
  const variance = sorted.reduce((s, v) => s + Math.pow(v - mean, 2), 0) / sorted.length;
  const round = (v) => +v.toFixed(2);
  return {
    p10: round(quantile(sorted, 0.10)),
    p25: round(quantile(sorted, 0.25)),
    p50: round(quantile(sorted, 0.50)),
    p75: round(quantile(sorted, 0.75)),
    p90: round(quantile(sorted, 0.90)),
    mean: round(mean),
    std: round(Math.sqrt(variance)),
  };
}

function meanAndStd(values) {
  if (!values.length) return { mean: 0, std: 0 };
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  const variance = values.reduce((s, v) => s + Math.pow(v - mean, 2), 0) / values.length;
  return {
    mean: +mean.toFixed(4),
    std: +Math.sqrt(variance).toFixed(4),
  };
}

function nearestAgeBucket(days) {
  if (!Number.isFinite(days) || days <= 1.5) return 1;
  for (const b of AGE_BUCKETS) {
    if (days <= b * 1.4) return b;
  }
  return 90;
}

/**
 * Builds a monthly aggregate JSON object for period "YYYY-MM".
 */
function buildMonthlyAggregate(period, records, { overlearningRate = 0, kalmanStates = {} } = {}) {
  const perItemType = {};
  const byAge = new Map();
  const daily = new Map();

  for (const r of records) {
    const type = ITEM_TYPES.includes(r.item_type) ? r.item_type : 'multiple_choice';
    if (!perItemType[type]) {
      perItemType[type] = { correct: 0, latencies: [], dts: [] };
    }
    if (r.response_correct) perItemType[type].correct++;
    if (Number.isFinite(r.response_time_ms)) perItemType[type].latencies.push(r.response_time_ms);
    if (Number.isFinite(r.delta_t_days)) perItemType[type].dts.push(r.delta_t_days);

    const bucket = nearestAgeBucket(r.delta_t_days);
    if (!byAge.has(bucket)) byAge.set(bucket, { n: 0, ok: 0 });
    const ab = byAge.get(bucket);
    ab.n++;
    if (r.response_correct) ab.ok++;

    const dayKey = typeof r.timestamp === 'string' ? r.timestamp.slice(0, 10) : '';
    if (dayKey) {
      if (!daily.has(dayKey)) daily.set(dayKey, { date: dayKey, n: 0, ok: 0 });
      const d = daily.get(dayKey);
      d.n++;
      if (r.response_correct) d.ok++;
    }
  }

  const perItemTypeSummary = {};
  for (const [type, bucket] of Object.entries(perItemType)) {
    const n = bucket.latencies.length;
    perItemTypeSummary[type] = {
      n,
      correct_rate: n > 0 ? +(bucket.correct / n).toFixed(4) : 0,
      latency_ms: summarizeValues(bucket.latencies),
      delta_t_days: summarizeValues(bucket.dts),
    };
  }

  const retentionByAge = {};
  for (const b of AGE_BUCKETS) {
    const entry = byAge.get(b);
    if (entry && entry.n > 0) {
      retentionByAge[String(b)] = +(entry.ok / entry.n).toFixed(4);
    }
  }

  const ksValues = Object.values(kalmanStates);
  const stabilities = ksValues.map((s) => s.x?.[0]).filter(Number.isFinite);
  const lambdas = ksValues.map((s) => s.x?.[1]).filter(Number.isFinite);
  const betas = ksValues.map((s) => s.x?.[2]).filter(Number.isFinite);
  const psis = ksValues.map((s) => s.x?.[3]).filter(Number.isFinite);

  const sStats = meanAndStd(stabilities);
  const lamStats = meanAndStd(lambdas);
  const betaStats = meanAndStd(betas);
  const psiStats = meanAndStd(psis);

  const dailySeries = [...daily.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => ({
      date: d.date,
      n: d.n,
      correct_rate: d.n > 0 ? +(d.ok / d.n).toFixed(4) : 0,
    }));

  return {
    schema_version: '1.0',
    period,
    count: records.length,
    per_item_type: perItemTypeSummary,
    retention_by_age_days: retentionByAge,
    overlearning_rate: +(+overlearningRate || 0).toFixed(4),
    kalman_summary: {
      stability_mean: sStats.mean,
      stability_std: sStats.std,
      lambda_mean: lamStats.mean,
      beta_mean: betaStats.mean,
      psi_mean: psiStats.mean,
      psi_std: psiStats.std,
    },
    daily: dailySeries,
  };
}

/**
 * Rolls up monthly aggregate objects into a single yearly aggregate "YYYY".
 */
function buildYearlyAggregate(year, monthlyAggregates) {
  const valid = (monthlyAggregates || []).filter((m) => m && m.period && m.period.startsWith(`${year}-`));
  const totalCount = valid.reduce((s, m) => s + (m.count || 0), 0);

  const perItemType = {};
  const qKeys = ['p10', 'p25', 'p50', 'p75', 'p90', 'mean', 'std'];

  for (const type of ITEM_TYPES) {
    let n = 0;
    let correctWeighted = 0;
    const latAcc = Object.fromEntries(qKeys.map((k) => [k, 0]));
    const dtAcc = Object.fromEntries(qKeys.map((k) => [k, 0]));

    for (const m of valid) {
      const entry = m.per_item_type?.[type];
      if (!entry || !entry.n) continue;
      n += entry.n;
      correctWeighted += entry.correct_rate * entry.n;
      for (const k of qKeys) {
        latAcc[k] += (entry.latency_ms?.[k] ?? 0) * entry.n;
        dtAcc[k] += (entry.delta_t_days?.[k] ?? 0) * entry.n;
      }
    }

    if (n > 0) {
      perItemType[type] = {
        n,
        correct_rate: +(correctWeighted / n).toFixed(4),
        latency_ms: Object.fromEntries(qKeys.map((k) => [k, +(latAcc[k] / n).toFixed(2)])),
        delta_t_days: Object.fromEntries(qKeys.map((k) => [k, +(dtAcc[k] / n).toFixed(2)])),
      };
    }
  }

  const retentionByAge = {};
  for (const b of AGE_BUCKETS) {
    const key = String(b);
    let wSum = 0;
    let valSum = 0;
    for (const m of valid) {
      if (Number.isFinite(m.retention_by_age_days?.[key]) && m.count > 0) {
        wSum += m.count;
        valSum += m.retention_by_age_days[key] * m.count;
      }
    }
    if (wSum > 0) retentionByAge[key] = +(valSum / wSum).toFixed(4);
  }

  const weightedMean = (fn) => {
    let w = 0;
    let s = 0;
    for (const m of valid) {
      const v = fn(m);
      if (Number.isFinite(v) && m.count > 0) {
        w += m.count;
        s += v * m.count;
      }
    }
    return w > 0 ? +(s / w).toFixed(4) : 0;
  };

  const sortedMonths = valid.slice().sort((a, b) => a.period.localeCompare(b.period));

  return {
    schema_version: '1.0',
    period: String(year),
    months_included: sortedMonths.map((m) => m.period),
    count: totalCount,
    per_item_type: perItemType,
    retention_by_age_days: retentionByAge,
    overlearning_rate: weightedMean((m) => m.overlearning_rate),
    kalman_summary: {
      stability_mean: weightedMean((m) => m.kalman_summary?.stability_mean),
      stability_std: weightedMean((m) => m.kalman_summary?.stability_std),
      lambda_mean: weightedMean((m) => m.kalman_summary?.lambda_mean),
      beta_mean: weightedMean((m) => m.kalman_summary?.beta_mean),
      psi_mean: weightedMean((m) => m.kalman_summary?.psi_mean),
      psi_std: weightedMean((m) => m.kalman_summary?.psi_std),
    },
    trend: {
      retention_30d: sortedMonths
        .filter((m) => Number.isFinite(m.retention_by_age_days?.['30']))
        .map((m) => ({ period: m.period, value: m.retention_by_age_days['30'] })),
      psi_mean: sortedMonths.map((m) => ({ period: m.period, value: m.kalman_summary?.psi_mean ?? 0 })),
      overlearning_rate: sortedMonths.map((m) => ({ period: m.period, value: m.overlearning_rate ?? 0 })),
    },
  };
}

module.exports = {
  AGE_BUCKETS,
  quantile,
  summarizeValues,
  buildMonthlyAggregate,
  buildYearlyAggregate,
};
