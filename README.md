# Adaptive Spaced Review

An **automatic, offline, single-user** adaptive spaced repetition plugin for [LearnHarness](https://github.com/amosblomqvist/learnharness) (Plugin API v1).

> **Maintenance policy:** This repository is provided as-is. Issues and pull requests are not actively monitored—if you want to modify or extend anything, please **fork this repository** for your own use.

---

## Overview

Everything runs **automatically under the hood**. The user only sees:

- A **compact dashboard** inside **Settings → Adaptive Spaced Review** (due items, estimated time, consolidated %, 7/30/90-day retention, 7-day learning curve, decay trajectories with uncertainty bands, and per-type accuracy/latency).
- **Export / Import data** (offline JSON backup with SHA-256 integrity hash, deduplication by `interaction_id`, and local `user_id` restoration).
- **Automatic localization** (`en` / `it`) following the app or browser locale.
- **No Home, Sidebar, or Graph buttons**—only a compact session-only top-bar debt badge that opens Settings.
- **Mandatory review dialog** on startup when items are due (no skip button; snooze retry `5m → 15m → 1h` if dismissed without completing).

---

## Architecture & Flow

```mermaid
flowchart TD
    A["LearnHarness Topic Graph<br/>(read-only propositions & chains)"] -->|auto sync| B["Item ↔ Proposition Map<br/>(persistent IDs)"]
    B --> C["Automatic Scheduler<br/>(quotas + prerequisite readiness)"]
    C -->|due items > 0| D["Opening Review Dialog<br/>(no skip · 4 formats)"]
    C -->|session chrome| E["Top-Bar Debt Badge<br/>(opens Settings)"]
    D -->|response + latency + hint| F["interactions.jsonl (v1.1)<br/>append-only log"]
    F --> G["EKF (Kalman Filter)<br/>cold start & uncertainty"]
    F --> H["Wickelgren Power Law<br/>mature model + FSRS-6 fallback"]
    G --> I["Overlearning Guard<br/>skip consolidated items"]
    H --> I
    F --> J["Monthly / Yearly Aggregates<br/>(quantiles p10–p90, mean, std)"]
    I --> C
    J --> K["Settings → Compact Dashboard<br/>& Export / Import (SHA-256)"]
```

---

## Mathematical Model

### 1. Wickelgren Power Law (Mature Phase)

Memory retention $m(t)$ at elapsed time $t$ (days) since the last review follows the power-law forgetting function ([Wixted & Carpenter, 2007](https://doi.org/10.1111/j.1467-9280.2007.01862.x); [Wickelgren, 1974](https://doi.org/10.3758/BF03198154)):

$$
m(t) = \lambda (1 + \beta t)^{-\psi}
$$

- $\lambda$ — initial trace strength at $t = 0$
- $\beta$ — time-scaling factor
- $\psi$ — forgetting-rate exponent

The optimal review interval $t^*$ for a target retention $r_{\text{target}}$ (default `0.90`) is solved analytically:

$$
t^* = \frac{\left(\lambda / r_{\text{target}}\right)^{1/\psi} - 1}{\beta}
$$

When an item lacks enough observations, the plugin falls back automatically to **FSRS-6** (adapted from [open-spaced-repetition/ts-fsrs](https://github.com/open-spaced-repetition/ts-fsrs)).

### 2. Extended Kalman Filter (Cold Start & Uncertainty)

To avoid overfitting a 3-parameter power law on sparse data, the plugin tracks a joint latent state vector $\mathbf{x}_k = [S_k,\; \lambda_k,\; \beta_k,\; \psi_k]^T$ and covariance matrix $\mathbf{P}_k$:

$$
\mathbf{K}_k = \mathbf{P}_{\text{pred}}\mathbf{H}_k^T\left(\mathbf{H}_k\mathbf{P}_{\text{pred}}\mathbf{H}_k^T + \mathbf{R}\right)^{-1}
$$

$$
\hat{\mathbf{x}}_{k|k} = \mathbf{x}_{\text{pred}} + \mathbf{K}_k\left(z_k - h(\mathbf{x}_{\text{pred}})\right)
$$

Updates use the numerically stable **Joseph form** for $\mathbf{P}_{k|k}$ so estimated uncertainty remains symmetric and positive semi-definite.

### 3. Overlearning Guard

An item is temporarily excluded from the review queue when its expected marginal gain is negligible:

$$
\Delta m_{\text{expected}} = m(t + \Delta t) - m(t) < \epsilon \quad (\text{default } \epsilon = 0.02)
$$

combined with consecutive fast, hint-free successes and low uncertainty $\text{std}(S)$ (more conservative threshold for `open_ended`). It reactivates automatically once $m(t) < 0.70$.

### 4. Balanced Selection with Prerequisites

Due, non-overlearned items are selected greedily across `multiple_choice` (50%), `open_ended` (25%), `cloze` (15%), and `matching` (10%) without exceeding a 60% per-session cap:

$$
\text{score} = \text{urgency}(t) \times \text{type\_priority} \times \text{novelty} \times \text{prerequisite\_readiness}
$$

Prerequisite readiness uses read-only edges from LearnHarness's topic graph so fragile prerequisites are reinforced before dependent items.

---

## Installation

1. Download `adaptive-spaced-review-v1.0.0.zip` from the latest **GitHub Release**.
2. Extract its contents into `<learning data>/plugins/adaptive-spaced-review/dist/` so that `manifest.json` sits directly inside `dist/`.
3. Open **Settings → Community plugins** in [LearnHarness](https://github.com/amosblomqvist/learnharness), click **Refresh**, and enable **Adaptive Spaced Review**.

Browse more plugins under the [`learnharness-plugin` GitHub topic](https://github.com/topics/learnharness-plugin).

---

## Development

```sh
npm install
npm run build
npm test
```

## References

- Wixted, J. T., & Carpenter, S. K. (2007). *The Wickelgren Power Law and the Ebbinghaus Savings Function*. Psychological Science. [doi:10.1111/j.1467-9280.2007.01862.x](https://doi.org/10.1111/j.1467-9280.2007.01862.x)
- Wickelgren, W. A. (1974). *Single-trace fragility theory of memory dynamics*. Memory & Cognition. [doi:10.3758/BF03198154](https://doi.org/10.3758/BF03198154)
- Tabibian, B., et al. (2019). *Enhancing human learning via spaced repetition optimization*. PNAS. [PMC6410796](https://pmc.ncbi.nlm.nih.gov/articles/PMC6410796/)
- LearnHarness: [github.com/amosblomqvist/learnharness](https://github.com/amosblomqvist/learnharness)
- FSRS-6 fallback: [github.com/open-spaced-repetition/ts-fsrs](https://github.com/open-spaced-repetition/ts-fsrs)

## License

- Plugin: **AGPL-3.0-only** ([`LICENSE`](LICENSE)).
- FSRS-6 fallback (`src/fsrs.cjs`): **MIT** ([`FSRS-LICENSE.txt`](FSRS-LICENSE.txt)).

*Built with AI assistance.*
