'use strict';

// Wickelgren power law forgetting model (Wixted & Carpenter 2007) — IDEA.md §4.4 & §5.
//   m(t) = lambda * (1 + beta * t)^(-psi)
// Where:
//   lambda : initial trace strength at t = 0
//   beta   : time-scaling constant
//   psi    : forgetting rate exponent

const clamp = (v, min, max) => Math.min(Math.max(v, min), max);

const DEFAULT_PARAMS = Object.freeze({
  lambda: 0.96,
  beta: 0.45,
  psi: 0.30,
});

function wickelgrenRecall(tDays, params = DEFAULT_PARAMS) {
  const lambda = clamp(params.lambda ?? DEFAULT_PARAMS.lambda, 0.2, 1.0);
  const beta = clamp(params.beta ?? DEFAULT_PARAMS.beta, 0.02, 10.0);
  const psi = clamp(params.psi ?? DEFAULT_PARAMS.psi, 0.03, 2.0);
  const t = Math.max(0, Number.isFinite(tDays) ? tDays : 0);
  return clamp(lambda * Math.pow(1 + beta * t, -psi), 0.001, 1.0);
}

/**
 * Computes optimal interval t* (days) such that m(t*) = targetRetention.
 * Returns null if lambda <= targetRetention.
 */
function optimalIntervalDays(params = DEFAULT_PARAMS, targetRetention = 0.90) {
  const lambda = clamp(params.lambda ?? DEFAULT_PARAMS.lambda, 0.2, 1.0);
  const beta = clamp(params.beta ?? DEFAULT_PARAMS.beta, 0.02, 10.0);
  const psi = clamp(params.psi ?? DEFAULT_PARAMS.psi, 0.03, 2.0);
  const target = clamp(targetRetention, 0.5, 0.97);
  if (lambda <= target) return 0.25; // immediate short review
  const ratio = lambda / target;
  const tStar = (Math.pow(ratio, 1 / psi) - 1) / beta;
  return clamp(+tStar.toFixed(4), 0.25, 3650);
}

/**
 * Regularized coordinate-descent fit for (lambda, beta, psi) against observed
 * (delta_t_days, quality) pairs, shrinking gently toward `prior`.
 */
function fitWickelgren(observations, prior = DEFAULT_PARAMS, regStrength = 0.08) {
  if (!Array.isArray(observations) || observations.length < 3) {
    return { ...prior, rmse: null, n: observations?.length ?? 0 };
  }

  let lambda = clamp(prior.lambda ?? DEFAULT_PARAMS.lambda, 0.4, 1.0);
  let beta = clamp(prior.beta ?? DEFAULT_PARAMS.beta, 0.05, 5.0);
  let psi = clamp(prior.psi ?? DEFAULT_PARAMS.psi, 0.05, 1.5);

  const loss = (lam, b, p) => {
    let mse = 0;
    for (const obs of observations) {
      const t = Math.max(0, Number.isFinite(obs.delta_t_days) ? obs.delta_t_days : 0);
      const y = clamp(obs.quality ?? (obs.response_correct ? 1 : 0), 0, 1);
      const pred = wickelgrenRecall(t, { lambda: lam, beta: b, psi: p });
      const err = pred - y;
      mse += err * err;
    }
    mse /= observations.length;
    // L2 regularization toward prior
    const reg = regStrength * (
      Math.pow(lam - (prior.lambda ?? DEFAULT_PARAMS.lambda), 2) +
      Math.pow(b - (prior.beta ?? DEFAULT_PARAMS.beta), 2) * 0.25 +
      Math.pow(p - (prior.psi ?? DEFAULT_PARAMS.psi), 2)
    );
    return mse + reg;
  };

  let bestLoss = loss(lambda, beta, psi);
  const steps = [
    { dLam: 0.08, dBeta: 0.20, dPsi: 0.12 },
    { dLam: 0.04, dBeta: 0.10, dPsi: 0.06 },
    { dLam: 0.02, dBeta: 0.05, dPsi: 0.03 },
    { dLam: 0.008, dBeta: 0.02, dPsi: 0.01 },
  ];

  for (const step of steps) {
    for (let iter = 0; iter < 12; iter++) {
      let improved = false;
      for (const dir of [-1, 1]) {
        const candLam = clamp(lambda + dir * step.dLam, 0.4, 1.0);
        const l1 = loss(candLam, beta, psi);
        if (l1 < bestLoss - 1e-7) {
          lambda = candLam;
          bestLoss = l1;
          improved = true;
        }

        const candBeta = clamp(beta + dir * step.dBeta, 0.05, 5.0);
        const l2 = loss(lambda, candBeta, psi);
        if (l2 < bestLoss - 1e-7) {
          beta = candBeta;
          bestLoss = l2;
          improved = true;
        }

        const candPsi = clamp(psi + dir * step.dPsi, 0.05, 1.5);
        const l3 = loss(lambda, beta, candPsi);
        if (l3 < bestLoss - 1e-7) {
          psi = candPsi;
          bestLoss = l3;
          improved = true;
        }
      }
      if (!improved) break;
    }
  }

  let sse = 0;
  for (const obs of observations) {
    const t = Math.max(0, Number.isFinite(obs.delta_t_days) ? obs.delta_t_days : 0);
    const y = clamp(obs.quality ?? (obs.response_correct ? 1 : 0), 0, 1);
    const err = wickelgrenRecall(t, { lambda, beta, psi }) - y;
    sse += err * err;
  }

  return {
    lambda: +lambda.toFixed(5),
    beta: +beta.toFixed(5),
    psi: +psi.toFixed(5),
    rmse: +Math.sqrt(sse / observations.length).toFixed(5),
    n: observations.length,
  };
}

/**
 * Computes predicted recall curve samples with approximate ±1σ uncertainty band
 * from the Kalman state covariance.
 */
function trajectorySamples(params, stdS = 0.08, horizonsDays = [0, 1, 2, 3, 5, 7, 14, 21, 30, 60, 90]) {
  return horizonsDays.map((t) => {
    const mean = wickelgrenRecall(t, params);
    const spread = clamp(stdS * (0.4 + 0.25 * Math.log1p(t)), 0.015, 0.25);
    return {
      day: t,
      m: +mean.toFixed(4),
      low: +clamp(mean - spread, 0, 1).toFixed(4),
      high: +clamp(mean + spread, 0, 1).toFixed(4),
    };
  });
}

/**
 * IDEA.md §5: Overlearning detection.
 * Marks an item `overlearned` when:
 *   1. marginal recall gain Δm = m(t + Δt) - m(t) < ε (default 0.02), OR current recall is already very high
 *   2. consecutive fast successes >= k (default 5, open_ended uses k+1 conservative)
 *   3. uncertainty std_s is reasonably low (or enough confirmations)
 * Reactivates once m(t) drops below reactivationThreshold (default 0.70).
 */
function evaluateOverlearning({
  currentRecall,
  proposedRecallGain,
  consecutiveFastSuccesses,
  itemType = 'multiple_choice',
  kalmanStdS = 0.05,
  settings = {},
  wasOverlearned = false,
}) {
  const epsilon = settings.overlearningEpsilon ?? 0.02;
  const reactivation = settings.reactivationThreshold ?? 0.70;
  const baseK = settings.overlearningConsecutive ?? 5;
  const requiredK = itemType === 'open_ended' ? baseK + 1 : baseK;
  const maxStd = itemType === 'open_ended' ? 0.35 : 0.42;

  if (wasOverlearned) {
    if (currentRecall < reactivation) {
      return { overlearned: false, reason: 'reactivated_below_threshold' };
    }
    return { overlearned: true, reason: 'still_consolidated' };
  }

  const lowGain = proposedRecallGain < epsilon;
  const enoughFast = consecutiveFastSuccesses >= requiredK;
  const confident = kalmanStdS <= maxStd;

  if (lowGain && enoughFast && confident) {
    return { overlearned: true, reason: 'marginal_gain_below_epsilon' };
  }
  return { overlearned: false, reason: null };
}

module.exports = {
  DEFAULT_PARAMS,
  wickelgrenRecall,
  optimalIntervalDays,
  fitWickelgren,
  trajectorySamples,
  evaluateOverlearning,
};
