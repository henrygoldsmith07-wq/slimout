# Learned adaptive-compression thresholds

Generated: 2026-08-25T06:26:56.513Z | slimout commit: 860730d14ba6c1128ad788eead1b1da7daaf8e51 | corpus: corpus-52-f25f6ab5
Evaluation set: 305 paired tasks + fixture cases | candidates evaluated: 1,969

> Constraint: zero critical-needle losses across the set, every acceptance clearing its bar by ≥ 1 point. Objective: maximize characters saved; tie-break on cushion then on higher bars.

| Level | Learned bar | Hand-picked default | Tasks routed |
| --- | ---: | ---: | ---: |
| aggressive | 0.91 | 0.99 | 280 |
| balanced | 0.71 | 0.82 | 18 |
| conservative | 0.41 | 0.55 | 5 |
| passthrough floor | 0.13 | 0.20 | 2 |

Saved under learned thresholds: **3,418,035 chars** (min cushion 9.0 pts, losses 0).
Saved under hand-picked defaults: 3,410,490 chars (losses 0).
