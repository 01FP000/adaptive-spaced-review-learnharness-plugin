# Changelog

All notable changes to **Adaptive Spaced Review** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/).

## [1.0.0] - 2026-12-22

### Added
- Automatic read-only sync with the LearnHarness Topic Graph (`ctx.learning.graph()`), anchoring items to persistent `proposition_id`s without mutating the core graph.
- Append-only JSONL v1.1 interaction log (`interactions.jsonl`) with write-time validation and recomputable `delta_t_*` / `prior_*` derivatives.
- Bias-free **auto-difficulty** using a silent delta timer (`response_time_ms - expected_time_ms`) combining question-type baselines (`multiple_choice`, `cloze`, `matching`, `open_ended`), reading length, and empirical-Bayes topic latency history.
- Automatic objective grading for all 4 question types (no self-rating buttons or subjective error-type dropdowns).
- Hybrid scheduling engine: Extended Kalman Filter (EKF) with Joseph-form covariance update for cold start, mature Wickelgren power law (`m(t) = λ(1 + βt)^(-ψ)`), and automatic FSRS-6 fallback.
- Overlearning guard that excludes consolidated items when marginal gain drops below `ε` after consecutive fast successes, and reactivates them when `m(t) < 0.70`.
- Question-type balancing with prerequisite readiness derived from the Topic Graph.
- Mandatory opening review dialog when items are due (no skip button; escalating snooze `5m → 15m → 1h`) and a compact session top-bar debt badge.
- Compact dashboard and offline **Export / Import** (SHA-256 integrity hash, deduplication by `interaction_id`, `user_id` restoration) directly inside **Settings → Adaptive Spaced Review**, auto-localized in `en` / `it`.
- Monthly and yearly quantile aggregate compression (`p10–p90`, mean, std) with automatic background maintenance.
