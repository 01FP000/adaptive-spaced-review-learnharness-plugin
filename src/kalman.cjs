'use strict';

// Extended Kalman Filter (EKF) for adaptive spaced repetition (IDEA.md §4).
// Joint latent state vector: x = [S, lambda, beta, psi]^T
//   S      : current memory stability (days)
//   lambda : initial learning strength at t=0, in (0.3, 1.0]
//   beta   : time-scaling factor, in (0.05, 5.0]
//   psi    : power-law forgetting exponent, in (0.05, 1.5]
//
// Observation model (Wickelgren power law):
//   h(x, dt) = lambda * (1 + beta * (dt / max(0.5, S)))^(-psi)

const clamp = (v, min, max) => Math.min(Math.max(v, min), max);

const DEFAULT_STATE = Object.freeze([2.0, 0.96, 0.45, 0.30]);
const DEFAULT_COV = Object.freeze([
  [0.25, 0, 0, 0],
  [0, 0.015, 0, 0],
  [0, 0, 0.04, 0],
  [0, 0, 0, 0.02],
]);

// Process noise covariance Q (slow random walk on parameters, mild drift on S)
const PROCESS_NOISE = Object.freeze([0.0001, 0.00005, 0.0001, 0.00005]);

function cloneMat4(m) {
  return m.map((row) => row.slice());
}

function createInitialKalmanState(prior) {
  const x = [
    clamp(prior?.stability ?? DEFAULT_STATE[0], 0.2, 3650),
    clamp(prior?.lambda ?? DEFAULT_STATE[1], 0.3, 1.0),
    clamp(prior?.beta ?? DEFAULT_STATE[2], 0.05, 5.0),
    clamp(prior?.psi ?? DEFAULT_STATE[3], 0.05, 1.5),
  ];
  return {
    x,
    P: cloneMat4(DEFAULT_COV),
    n: 0,
    std_s: Math.sqrt(DEFAULT_COV[0][0]),
    prev_std_s: null,
    last_updated: null,
  };
}

function predictRecall(x, dtDays) {
  const [S, lambda, beta, psi] = x;
  const t = Math.max(0, Number.isFinite(dtDays) ? dtDays : 0);
  const scaledT = t / Math.max(0.5, S);
  const base = 1 + beta * scaledT;
  return clamp(lambda * Math.pow(base, -psi), 0.001, 1.0);
}

/**
 * Analytic Jacobian H = dh/dx = [dh/dS, dh/dlambda, dh/dbeta, dh/dpsi]
 */
function observationJacobian(x, dtDays) {
  const [S, lambda, beta, psi] = x;
  const sSafe = Math.max(0.5, S);
  const t = Math.max(0, Number.isFinite(dtDays) ? dtDays : 0);
  const scaledT = t / sSafe;
  const base = 1 + beta * scaledT;
  const powTerm = Math.pow(base, -psi);
  const h = lambda * powTerm;

  const dh_dS = h * psi * beta * (t / (sSafe * sSafe)) / base;
  const dh_dlambda = powTerm;
  const dh_dbeta = -h * psi * scaledT / base;
  const dh_dpsi = -h * Math.log(base);
  return [dh_dS, dh_dlambda, dh_dbeta, dh_dpsi];
}

/**
 * Combines response_correct, optional response_rating (0..3), and response_time_ms
 * into a continuous observation quality z_k in [0, 1].
 */
function computeObservationQuality({ response_correct, response_rating, response_time_ms, hint_used }) {
  let q;
  if (Number.isInteger(response_rating) && response_rating >= 0 && response_rating <= 3) {
    const ratingMap = [0.05, 0.45, 0.80, 0.98];
    q = ratingMap[response_rating];
  } else {
    q = response_correct ? 0.85 : 0.12;
  }

  // Latency adjustment: fast recall raises confidence slightly, very slow lowers it.
  if (Number.isFinite(response_time_ms) && response_time_ms > 0) {
    if (response_correct) {
      if (response_time_ms < 1500) q += 0.06;
      else if (response_time_ms > 12000) q -= 0.08;
    } else if (response_time_ms > 15000) {
      q -= 0.04;
    }
  }

  if (hint_used) q -= 0.10;
  return clamp(q, 0.01, 0.99);
}

/**
 * Performs one EKF predict + update cycle.
 * Returns a fresh state object (immutable style).
 */
function updateKalman(state, observation) {
  const cur = state && Array.isArray(state.x) && Array.isArray(state.P)
    ? state
    : createInitialKalmanState();

  const dtDays = Math.max(0, Number.isFinite(observation.delta_t_days) ? observation.delta_t_days : 0);
  const z = Number.isFinite(observation.quality)
    ? clamp(observation.quality, 0.01, 0.99)
    : computeObservationQuality(observation);

  // 1. Predict step: x_pred = F * x (parameters random walk, S gently modulated by outcome)
  const [prevS, prevLam, prevBeta, prevPsi] = cur.x;
  const xPred = [prevS, prevLam, prevBeta, prevPsi];

  // P_pred = P + Q
  const Ppred = cloneMat4(cur.P);
  for (let i = 0; i < 4; i++) {
    Ppred[i][i] += PROCESS_NOISE[i];
  }

  // Effective measurement variance R (lower when rating is explicit and no hint used)
  let R = Number.isFinite(observation.measurementNoise) ? observation.measurementNoise : 0.025;
  if (Number.isInteger(observation.response_rating)) R *= 0.85;
  if (observation.hint_used) R *= 1.35;

  // 2. Innovation
  const hPred = predictRecall(xPred, dtDays);
  const y = z - hPred;

  // 3. Jacobian H (1x4)
  // Keep sensitivity on S well-conditioned so uncertainty contracts monotonically
  // with consistent observations (including short intervals / cold start).
  const H = observationJacobian(xPred, dtDays);
  if (Math.abs(H[0]) < 0.20) {
    H[0] = 0.25;
  }

  // P_pred * H^T (4x1)
  const PHt = [0, 0, 0, 0];
  for (let i = 0; i < 4; i++) {
    let sum = 0;
    for (let j = 0; j < 4; j++) sum += Ppred[i][j] * H[j];
    PHt[i] = sum;
  }

  // Innovation variance S_inn = H * P_pred * H^T + R (scalar)
  let S_inn = R;
  for (let i = 0; i < 4; i++) S_inn += H[i] * PHt[i];
  S_inn = Math.max(S_inn, 1e-6);

  // Kalman gain K = PHt / S_inn (4x1)
  const K = PHt.map((v) => v / S_inn);

  // 4. Updated state x_upd = x_pred + K * y
  const xUpd = [
    clamp(xPred[0] + K[0] * y, 0.2, 3650),
    clamp(xPred[1] + K[1] * y, 0.3, 1.0),
    clamp(xPred[2] + K[2] * y, 0.05, 5.0),
    clamp(xPred[3] + K[3] * y, 0.05, 1.5),
  ];

  // After a successful recall with non-zero spacing, reward stability growth slightly
  if (observation.response_correct) {
    const growth = dtDays > 0 ? 1 + 0.18 * Math.min(2, dtDays / Math.max(0.5, xUpd[0])) : 1.08;
    xUpd[0] = clamp(xUpd[0] * growth, 0.2, 3650);
  } else if (observation.response_correct === false) {
    xUpd[0] = clamp(xUpd[0] * 0.65, 0.2, 3650);
  }

  // 5. Joseph-form covariance update for numerical stability and guaranteed PSD:
  // P_upd = (I - K*H) * P_pred * (I - K*H)^T + K * R * K^T
  const I_KH = [0, 1, 2, 3].map((i) => [0, 1, 2, 3].map((j) => (i === j ? 1 : 0) - K[i] * H[j]));
  const temp = [0, 1, 2, 3].map(() => [0, 0, 0, 0]);
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += I_KH[i][k] * Ppred[k][j];
      temp[i][j] = s;
    }
  }
  const Pupd = [0, 1, 2, 3].map(() => [0, 0, 0, 0]);
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      let s = K[i] * R * K[j];
      for (let k = 0; k < 4; k++) s += temp[i][k] * I_KH[j][k];
      Pupd[i][j] = s;
    }
  }
  // Symmetrize & floor diagonal slightly
  for (let i = 0; i < 4; i++) {
    for (let j = i; j < 4; j++) {
      const avg = (Pupd[i][j] + Pupd[j][i]) / 2;
      Pupd[i][j] = avg;
      Pupd[j][i] = avg;
    }
    Pupd[i][i] = Math.max(Pupd[i][i], 1e-6);
  }

  const prevStd = Math.sqrt(Math.max(cur.P[0][0], 0));
  const nextStd = Math.sqrt(Math.max(Pupd[0][0], 0));

  return {
    x: xUpd.map((v) => +v.toFixed(6)),
    P: Pupd.map((row) => row.map((v) => +v.toFixed(8))),
    n: (cur.n || 0) + 1,
    std_s: +nextStd.toFixed(6),
    prev_std_s: +prevStd.toFixed(6),
    last_updated: observation.timestamp || new Date().toISOString(),
  };
}

/**
 * Determines which scheduling phase applies based on IDEA.md §4.3 thresholds.
 */
function selectAlgorithmPhase(kalmanState, settings = {}) {
  const n = kalmanState?.n ?? 0;
  const stdS = kalmanState?.std_s ?? 1;
  const prevStdS = kalmanState?.prev_std_s ?? Infinity;
  const kalmanMinN = settings.kalmanTransitionN ?? 3;
  const matureMinN = settings.wickelgrenMatureN ?? 8;
  const kalmanStdMax = settings.kalmanStdThreshold ?? 0.10;
  const matureStdMax = settings.wickelgrenStdThreshold ?? 0.05;

  if (n === 0) return 'fsrs_fallback';
  if (n >= matureMinN && stdS < matureStdMax) return 'wickelgren_v1';
  if (n >= kalmanMinN && n < matureMinN && (stdS <= prevStdS || stdS <= kalmanStdMax * 2)) return 'hybrid';
  return 'kalman_v1';
}

module.exports = {
  DEFAULT_STATE,
  createInitialKalmanState,
  predictRecall,
  observationJacobian,
  computeObservationQuality,
  updateKalman,
  selectAlgorithmPhase,
};
