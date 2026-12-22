# Adaptive Spaced Review

[![Version](https://img.shields.io/badge/version-1.0.0-blue)](https://github.com/01FP000/adaptive-spaced-review-learnharness-plugin/releases/latest)
[![LearnHarness](https://img.shields.io/badge/LearnHarness-Plugin%20API%20v1-6366f1)](https://github.com/amosblomqvist/learnharness)
[![Offline](https://img.shields.io/badge/storage-100%25%20offline-22c55e)](#privacy--storage)
[![License: MITNC-1.0](https://img.shields.io/badge/license-MITNC--1.0-red)](LICENSE)

Automatic, offline spaced repetition plugin for [LearnHarness](https://github.com/amosblomqvist/learnharness).

Everything runs in the background. You only see a **compact dashboard** and **Export / Import** inside **Settings → Adaptive Spaced Review** (auto-localized in **English** and **Italian**).

**[Download v1.0.0](https://github.com/01FP000/adaptive-spaced-review-learnharness-plugin/releases/latest)** · **[Changelog](CHANGELOG.md)** · **[License](LICENSE)**

> **Maintenance policy:** Provided as-is. Issues and pull requests are not actively monitored — please **fork** this repository if you want to customize it.

---

## Highlights

- **Zero clutter** — no buttons in Home, Sidebar, or Graph. Only a compact top-bar debt badge during sessions that opens Settings.
- **Mandatory review dialog** — opens automatically when items are due. No skip button; dismissing schedules snooze retries (`5m → 15m → 1h`).
- **Bias-free auto-difficulty** — no self-rating buttons and no subjective error dropdowns. Correctness is graded automatically and difficulty is computed from a silent **delta timer** against each question type and topic baseline.
- **Adaptive hybrid scheduling** — Extended Kalman Filter (EKF) for cold start, **Wickelgren power law** for mature items, and automatic **FSRS-6** fallback.
- **Overlearning guard** — excludes already consolidated items and reactivates them automatically when predicted recall drops below `70%`.
- **Automatic compression & backup** — rolls up interactions into monthly/yearly quantile aggregates (`p10–p90`) with SHA-256 verified JSON export/import.

---

## How It Works

```mermaid
flowchart LR
    A["LearnHarness Topic Graph"] -->|"read-only sync"| B["Item-Proposition Map"]
    B --> C["Scheduler (quotas + prereqs)"]
    C -->|"items due"| D["Review Dialog (no skip)"]
    D -->|"answer + timer"| E["Auto-Grade & Delta Timer"]
    E --> F["EKF / Wickelgren / FSRS-6"]
    F --> G["Overlearning Guard"]
    G --> C
    E --> H["JSONL Log & Rollups"]
    H --> I["Settings Dashboard"]
```

### Question-Type Baselines

| Type | Base Expected Time | Grading Method |
| --- | ---: | --- |
| `multiple_choice` | `6 s` | Exact option match |
| `cloze` | `10 s` | Normalized term match |
| `matching` | `15 s` | All pairs matched |
| `open_ended` | `25 s` | Token-overlap similarity (`≥ 45%`) |

Prompts longer than 80 characters add `+25 ms/char` (capped at `+8 s`). As correct, hint-free answers accumulate per topic, the expected time smoothly blends toward that topic's median latency via empirical-Bayes shrinkage.

---

## Scheduling Model

### 1. Bias-Free Auto-Difficulty (Delta Timer)

```math
\Delta t = t_{\text{resp}} - t_{\text{expected}}, \quad z = \frac{\Delta t}{t_{\text{expected}}}
```

```math
s = \text{clamp}\left(2.0 - 1.15 \tanh(1.35 z) - p_{\text{hint}}, 1.0, 3.0\right)
```

| Outcome | Score | Mapped Rating |
| --- | :---: | --- |
| Incorrect | `0.00` | `0 · Again` |
| Correct | `< 1.50` | `1 · Hard` |
| Correct | `1.50 – 2.54` | `2 · Good` |
| Correct | `>= 2.55` | `3 · Easy` |

### 2. Wickelgren Power Law & Optimal Interval

Retention $m(t)$ after $t$ elapsed days ([Wixted & Carpenter, 2007](https://doi.org/10.1111/j.1467-9280.2007.01862.x); [Wickelgren, 1974](https://doi.org/10.3758/BF03198154)):

```math
m(t) = \lambda (1 + \beta t)^{-\psi}, \quad t^* = \frac{(\lambda / r_{\text{target}})^{1/\psi} - 1}{\beta}
```

Default target retention is $r_{\text{target}} = 0.90$.

### 3. Extended Kalman Filter (Cold Start)

Tracks joint state $\mathbf{x}_k = [S_k,\, \lambda_k,\, \beta_k,\, \psi_k]^T$ and covariance $\mathbf{P}_k$ using a numerically stable **Joseph-form** update, falling back automatically to **FSRS-6** ([ts-fsrs](https://github.com/open-spaced-repetition/ts-fsrs)) when data is sparse.

---

## Installation

1. Download **`adaptive-spaced-review-1.0.0.zip`** from the [latest Release](https://github.com/01FP000/adaptive-spaced-review-learnharness-plugin/releases/latest).
2. Extract its contents into `<learning-data>/plugins/adaptive-spaced-review/dist/` so `manifest.json` sits directly inside `dist/`.
3. Open [LearnHarness](https://github.com/amosblomqvist/learnharness) → **Settings → Community plugins** → **Refresh**, then enable **Adaptive Spaced Review**.

Browse more plugins under the [`learnharness-plugin` GitHub topic](https://github.com/topics/learnharness-plugin).

---

## Privacy & Storage

- **100% offline, single-user** — no accounts, no telemetry, no external requests.
- Data lives strictly in the plugin's local `data/` directory (`interactions.jsonl`, `items.json`, `item_proposition_map.json`, `kalman_state.json`, `model.json`, and `aggregates/`).
- Reads `ctx.learning.graph()` strictly **read-only** — never mutates the core LearnHarness graph.
- Exports bundle everything into a single JSON file with a SHA-256 integrity hash; imports verify the hash, deduplicate by `interaction_id`, and restore the local `user_id`.

---

## Development

```sh
npm install
npm run build
npm test
```

## References & License

- Wixted, J. T., & Carpenter, S. K. (2007). *The Wickelgren Power Law and the Ebbinghaus Savings Function*. [doi:10.1111/j.1467-9280.2007.01862.x](https://doi.org/10.1111/j.1467-9280.2007.01862.x)
- Wickelgren, W. A. (1974). *Single-trace fragility theory of memory dynamics*. [doi:10.3758/BF03198154](https://doi.org/10.3758/BF03198154)
- Tabibian, B., et al. (2019). *Enhancing human learning via spaced repetition optimization*. [PMC6410796](https://pmc.ncbi.nlm.nih.gov/articles/PMC6410796/)
- Plugin license: **MIT + NO CLAUDE (MITNC-1.0)** ([`LICENSE`](LICENSE), based on [the-shop/mitnc](https://github.com/the-shop/mitnc)) · FSRS-6 fallback (`src/fsrs.cjs`): **MIT** ([`FSRS-LICENSE.txt`](FSRS-LICENSE.txt))

*Built with AI assistance.*
