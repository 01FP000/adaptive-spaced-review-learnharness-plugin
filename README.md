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
- **Bias-free auto-difficulty** — no self-rating buttons and no subjective error dropdowns. Correctness is graded automatically and difficulty is derived from a silent **delta timer**.
- **Hybrid scheduling engine** — Extended Kalman Filter (EKF) for cold start, **Wickelgren power law** for mature items, and automatic **FSRS-6** fallback.
- **Overlearning guard** — skips already consolidated items and reactivates them automatically when predicted recall drops below `70%`.
- **Automatic compression & backup** — rolls up interactions into monthly/yearly quantile aggregates (`p10–p90`) with SHA-256 verified JSON export/import.

---

## Architecture & Data Flow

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

Every review appends an immutable record to `interactions.jsonl`. The scheduler reads the LearnHarness graph strictly **read-only** and never writes back to core graph data.

---

## Item Lifecycle

```mermaid
stateDiagram-v2
    [*] --> ColdStart: New item synced
    ColdStart --> EKF_Hybrid: First reviews logged (FSRS-6 + EKF)
    EKF_Hybrid --> Wickelgren: Enough observations & low std(S)
    Wickelgren --> Overlearned: Fast hint-free streak & gain < epsilon
    Overlearned --> Wickelgren: Predicted recall m(t) < 70%
    EKF_Hybrid --> EKF_Hybrid: Incorrect answer (interval reset)
    Wickelgren --> Wickelgren: Scheduled at optimal interval t*
```

- **Cold start:** uses conservative priors and **FSRS-6** ([ts-fsrs](https://github.com/open-spaced-repetition/ts-fsrs)) to avoid overfitting sparse observations.
- **Hybrid phase:** blends **EKF** state estimates (`[S, λ, β, ψ]` with Joseph-form covariance updates) and Wickelgren predictions.
- **Mature phase:** schedules reviews analytically using the fitted **Wickelgren power law**.
- **Overlearned:** excludes the item from review debt once marginal gain falls below `ε` after consecutive fast, hint-free successes; automatically reactivates below `m(t) = 0.70`.

---

## Bias-Free Auto-Difficulty (Delta Timer)

Instead of asking the learner how hard a question felt, the plugin measures response time silently and compares it against the expected time for that **question type**, **reading length**, and **topic history**:

```math
\Delta t = t_{\text{resp}} - t_{\text{expected}}, \quad z = \frac{\Delta t}{t_{\text{expected}}}
```

```math
s = \text{clamp}\left(2.0 - 1.15 \tanh(1.35 z) - p_{\text{hint}}, 1.0, 3.0\right)
```

```mermaid
xychart-beta
    title "Auto-Difficulty Score s(z) for a Correct, Hint-Free Answer"
    x-axis "Normalized Delta Time z = (t_resp - t_expected) / t_expected" ["-0.8", "-0.6", "-0.4", "-0.2", "0.0", "+0.2", "+0.4", "+0.6", "+0.8"]
    y-axis "Score (1 = Hard, 2 = Good, 3 = Easy)" 0.5 --> 3.2
    line [2.91, 2.77, 2.57, 2.30, 2.00, 1.70, 1.43, 1.23, 1.09]
```

| Outcome | Score | Mapped Rating | Meaning |
| --- | :---: | --- | --- |
| Incorrect | `0.00` | `0 · Again` | Objective mismatch — schedule short retry |
| Correct | `< 1.50` | `1 · Hard` | Much slower than expected, or used a hint |
| Correct | `1.50 – 2.54` | `2 · Good` | Near the expected time for type & topic |
| Correct | `>= 2.55` | `3 · Easy` | Significantly faster than expected, no hints |

### Question-Type Baselines

| Type | Base Expected Time | Objective Grading |
| --- | ---: | --- |
| `multiple_choice` | `6 s` | Exact option match |
| `cloze` | `10 s` | Normalized term match |
| `matching` | `15 s` | All pairs matched |
| `open_ended` | `25 s` | Token-overlap similarity (`>= 45%`) |

Prompts longer than 80 characters add `+25 ms/char` (capped at `+8 s`). As correct, hint-free answers accumulate per topic, `t_expected` smoothly blends toward that topic's median latency via empirical-Bayes shrinkage.

---

## Wickelgren Memory Decay Curve

For mature items, predicted retention $m(t)$ after $t$ days follows the Wickelgren power law ([Wixted & Carpenter, 2007](https://doi.org/10.1111/j.1467-9280.2007.01862.x); [Wickelgren, 1974](https://doi.org/10.3758/BF03198154)):

```math
m(t) = \lambda (1 + \beta t)^{-\psi}, \quad t^* = \frac{(\lambda / r_{\text{target}})^{1/\psi} - 1}{\beta}
```

The chart below plots the default prior curve (`λ = 0.96`, `β = 0.45`, `ψ = 0.30`) across 0–90 days:

```mermaid
xychart-beta
    title "Default Wickelgren Retention m(t) (%) Over Elapsed Days"
    x-axis "Days Since Last Review" ["0d", "1d", "3d", "7d", "14d", "30d", "60d", "90d"]
    y-axis "Predicted Recall (%)" 0 --> 100
    line [96.0, 85.9, 74.3, 62.6, 52.9, 43.0, 35.3, 31.4]
    line [90.0, 90.0, 90.0, 90.0, 90.0, 90.0, 90.0, 90.0]
    line [70.0, 70.0, 70.0, 70.0, 70.0, 70.0, 70.0, 70.0]
```

- **Top flat line (`90%`)** — default target retention `r_target` where the next optimal review `t*` is scheduled.
- **Lower flat line (`70%`)** — reactivation threshold: any item previously marked *overlearned* re-enters the queue if predicted recall drops below this line.

---

## Question-Type Balancing

```mermaid
pie showData
    title Default Target Question-Type Quotas (%)
    "Multiple Choice" : 50
    "Open Ended" : 25
    "Cloze" : 15
    "Matching" : 10
```

When accuracy on `open_ended` falls below `70%`, the scheduler shifts `+5%` toward open-ended items while enforcing a `60%` per-session cap and prioritizing items whose Topic Graph prerequisites are ready.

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
