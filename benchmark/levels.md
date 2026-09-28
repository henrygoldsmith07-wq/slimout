# SLIMOUT compression levels — conservative vs balanced vs aggressive

Generated: 2026-09-28T13:48:43.828Z
SLIMOUT commit: 25111122f1df2d9d00e92ea40d9889eb3ae856e4
Benchmark version: 0.4.0
Corpus version: corpus-1146-4b00ddbc
Operating system: Windows_NT 10.0.19045 x64

> **Synthetic corpus — regression evidence only.** Same 300 deterministic tasks (seed 12648430) run through each compression level. This measures how much headroom aggressive compression has and where it starts losing fixability; it does not by itself justify enabling aggressive mode as a default.

## Cross-level summary

| Level | Raw success | SLIMOUT success | Difference (SLIMOUT−raw) | 90% CI | Discordant (raw-only) | Token reduction | Net tokens |
| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: |
| conservative | 97.0% | 97.0% | 0.00 pts | -1.00 to 1.00 | 0 | 98% | +1,226,050 |
| balanced | 97.0% | 97.0% | 0.00 pts | -1.00 to 1.00 | 0 | 98% | +1,226,050 |
| aggressive | 97.0% | 97.0% | 0.00 pts | -1.00 to 1.00 | 0 | 98% | +1,226,050 |

## Equivalence per level (TOST ±5 points)

- **conservative**: demonstrated — Equivalent: the difference in task success is within ±5 points (90% CI -1.0 to 1.0, n=300).
- **balanced**: demonstrated — Equivalent: the difference in task success is within ±5 points (90% CI -1.0 to 1.0, n=300).
- **aggressive**: demonstrated — Equivalent: the difference in task success is within ±5 points (90% CI -1.0 to 1.0, n=300).

> Sample-size note: About 248 paired cases are needed to show equivalence within ±5 points at 80% power, assuming the arms disagree on 10% of cases.

## Per-tool reduction and retention by level

| Tool | n | Conservative red. | Balanced red. | Aggressive red. | Aggressive losses (raw-only) |
| --- | ---: | ---: | ---: | ---: | ---: |
| cargo | 15 | 69% | 69% | 69% | 0 |
| docker | 12 | 0% | 0% | 0% | 0 |
| eslint | 24 | 3% | 3% | 3% | 0 |
| generic | 24 | 95% | 95% | 95% | 0 |
| gha | 12 | 48% | 48% | 48% | 0 |
| git | 12 | 0% | 0% | 0% | 0 |
| go | 15 | 0% | 0% | 0% | 0 |
| gradle | 12 | 0% | 0% | 0% | 0 |
| k8s | 12 | 23% | 23% | 23% | 0 |
| maven | 12 | 0% | 0% | 0% | 0 |
| next | 6 | 25% | 25% | 25% | 0 |
| pm | 18 | 8% | 8% | 8% | 0 |
| pytest | 24 | 52% | 52% | 52% | 0 |
| terraform | 12 | 0% | 0% | 0% | 0 |
| tsc | 36 | 3% | 3% | 3% | 0 |
| vitest | 54 | 99% | 99% | 99% | 0 |

## Where aggressive loses cases (raw succeeds, aggressive fails)

> Aggressive retained all needles on this corpus — the loss budget is untested here. Real-corpus failures will be harsher.

## Recommendation logic (not auto-enabled)

```
Adaptive compression MAY be considered when ALL hold on a REAL corpus:
  1. balanced shows equivalence within margin on real captured tasks
  2. aggressive shows equivalence OR its extra savings exceed retry costs
  3. per-tool analysis shows no tool family with systematic losses
Until then: default stays "balanced". No config change ships from this file.
```

## Provenance

```
slimout commit: 25111122f1df2d9d00e92ea40d9889eb3ae856e4
benchmark version: 0.4.0
corpus version: corpus-1146-4b00ddbc
execution date: 2026-09-28T13:48:43.828Z
```
