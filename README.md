# Adaptive Spaced Review (`adaptive-spaced-review`)

An **automatic, offline, single-user** adaptive spaced repetition plugin for [LearnHarness](https://github.com/learnharness) (Plugin API v1).

> **Maintenance policy:** This repository is provided as-is. Issues and pull requests are not actively monitored—if you want to change or extend anything, please **fork this repository** and customize it for your own use.

## How it works

Everything runs **automatically under the hood**. The user only sees:

- A **compact dashboard** inside **Settings → Adaptive Spaced Review** (due items, estimated time, consolidated/overlearned %, 7/30/90-day retention, 7-day learning curve, memory decay trajectories `m(t)` with ±1σ uncertainty bands, and per-type accuracy/latency).
- **Export / Import data** (offline JSON backup with SHA-256 integrity hash, deduplication by `interaction_id`, and local `user_id` restoration).
- **Automatic language switching** (`en` / `it`) following the app/browser locale.
- **No Home / Sidebar / Graph clutter**: only a compact session-only top-bar debt badge that opens Settings.
- **Mandatory review dialog** on startup when items are due (no skip button; snooze retry 5 min → 15 min → 1 h if dismissed without completing).

### Under the hood (automatic)

- **Append-only JSONL v1.1 log (`interactions.jsonl`)** with write-time validation and recomputable `delta_t_*` and `prior_*` derivatives.
- **Read-only Topic Graph sync** (`ctx.learning.graph()`) on startup, host events (debounced), and background maintenance—anchors items to persistent `proposition_id`s without mutating the core graph.
- **Extended Kalman Filter (EKF)** tracking joint latent state `[S, λ, β, ψ]` and covariance `P` (Joseph-form update).
- **Mature Wickelgren power law** `m(t) = λ(1 + βt)^(-ψ)` (Wixted & Carpenter 2007) with regularized fitting and automatic **FSRS-6** fallback.
- **Overlearning guard**: excludes consolidated items when marginal recall gain falls below `ε` after consecutive fast successes, reactivating when `m(t) < 0.70`.
- **Question-type balancing & prerequisite readiness** across `multiple_choice`, `open_ended`, `cloze`, and `matching`.
- **Monthly/yearly distribution compression** (`aggregates/monthly/YYYY-MM.json`, `aggregates/yearly/YYYY.json`) with quantiles (p10–p90), mean, std, and 12-month raw-JSONL retention.

## Installation (from Release ZIP)

1. Download the `.zip` asset from the latest GitHub Release.
2. Extract its contents into `<learning data>/plugins/adaptive-spaced-review/dist/` so that `manifest.json` sits directly inside `dist/`.
3. Open **Settings → Community plugins** in LearnHarness, click **Refresh**, and enable **Adaptive Spaced Review**.

## Development

```sh
npm install
npm run build
npm test
```

## License

- Plugin: **AGPL-3.0-only** (see `LICENSE`).
- FSRS-6 fallback (`src/fsrs.cjs`): adapted from `ts-fsrs` (**MIT**, Open Spaced Repetition — see `FSRS-LICENSE.txt`).
