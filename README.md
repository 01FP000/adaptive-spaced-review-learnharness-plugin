# Adaptive Spaced Review

An **automatic, offline** spaced repetition plugin for [LearnHarness](https://github.com/amosblomqvist/learnharness).

Everything runs in the background. You only see a **compact dashboard** and **Export / Import** inside **Settings → Adaptive Spaced Review** (auto-translated in `en` / `it`).

> **Note:** Provided as-is. Issues and pull requests are not actively monitored—feel free to **fork** this repository to customize it.

## How it works

```mermaid
flowchart LR
    A[LearnHarness Topic Graph] --> B[Auto Sync]
    B --> C[EKF + Wickelgren / FSRS-6]
    C --> D[Review Dialog<br/>no skip · no self-rating]
    D --> E[Auto-Grade +<br/>Delta-Timer Δt]
    E --> F[JSONL Log +<br/>Monthly/Yearly Aggregates]
    F --> G[Settings Dashboard<br/>& Export / Import]
```

- **Zero clutter** — no buttons in Home, Sidebar, or Graph. Only a compact top-bar debt badge during sessions (opens Settings).
- **Mandatory review dialog** — opens automatically when items are due, with no skip button and snooze retry (`5m → 15m → 1h`).
- **Bias-free auto-difficulty** — no self-rating buttons. Correctness is checked automatically and difficulty is derived from a silent delta timer comparing response time against the expected time for that question type and topic.
- **Overlearning guard** — skips already consolidated items and reactivates them when recall drops below `70%`.
- **Offline & portable** — all data stays in the plugin's local `data/` folder, with SHA-256 verified JSON export/import.

## Formulas

**Auto-difficulty (delta timer):**

$$z = \frac{t_{\text{resp}} - t_{\text{expected}}}{t_{\text{expected}}}, \quad s = \text{clamp}\!\left(2.0 - 1.15\tanh(1.35\,z) - p_{\text{hint}},\; 1.0,\; 3.0\right)$$

Incorrect answers score `0` (`Again`). Correct answers map to `Hard` (`< 1.50`), `Good` (`1.50–2.54`), or `Easy` (`≥ 2.55`). $t_{\text{expected}}$ combines question-type baseline (`multiple_choice` 6s, `cloze` 10s, `matching` 15s, `open_ended` 25s), prompt reading length, and smoothed topic history.

**Wickelgren power law** ([Wixted & Carpenter, 2007](https://doi.org/10.1111/j.1467-9280.2007.01862.x)):

$$m(t) = \lambda (1 + \beta t)^{-\psi}$$

**Optimal interval** for target retention $r$ (default `0.90`):

$$t^* = \frac{(\lambda / r)^{1/\psi} - 1}{\beta}$$

**Extended Kalman Filter (cold start):**

$$\mathbf{K}_k = \mathbf{P}^-\mathbf{H}^T(\mathbf{H}\mathbf{P}^-\mathbf{H}^T + \mathbf{R})^{-1}, \quad \hat{\mathbf{x}}_k = \mathbf{x}^- + \mathbf{K}_k(z_k - h(\mathbf{x}^-))$$

When data is sparse, scheduling falls back automatically to **FSRS-6** ([ts-fsrs](https://github.com/open-spaced-repetition/ts-fsrs)).

## Install

1. Download **`adaptive-spaced-review-1.0.0.zip`** from the [latest Release](https://github.com/01FP000/adaptive-spaced-review-learnharness-plugin/releases/latest).
2. Extract it into `<learning-data>/plugins/adaptive-spaced-review/dist/` (so `manifest.json` is directly inside `dist/`).
3. In [LearnHarness](https://github.com/amosblomqvist/learnharness): **Settings → Community plugins → Refresh** and enable **Adaptive Spaced Review**.

More plugins: [`learnharness-plugin` topic](https://github.com/topics/learnharness-plugin).

## Build

```sh
npm install && npm run build && npm test
```

## Sources & License

- [Wixted & Carpenter (2007)](https://doi.org/10.1111/j.1467-9280.2007.01862.x) · [Wickelgren (1974)](https://doi.org/10.3758/BF03198154) · [Tabibian et al. (2019)](https://pmc.ncbi.nlm.nih.gov/articles/PMC6410796/)
- Plugin: **AGPL-3.0** ([`LICENSE`](LICENSE)) · FSRS-6 fallback: **MIT** ([`FSRS-LICENSE.txt`](FSRS-LICENSE.txt))

*Built with AI assistance.*
