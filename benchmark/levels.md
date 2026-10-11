# SLIMOUT compression levels — conservative vs balanced vs aggressive

Generated: 2026-10-10T13:19:50.673Z
SLIMOUT commit: f0eae6ce0aee484512c971149dc1232b2e8a5808
Benchmark version: 0.4.0
Corpus version: corpus-1146-187e4f96
Operating system: Windows_NT 10.0.19045 x64

> **Synthetic corpus — regression evidence only.** Same 250 deterministic tasks (seed 12648430) run through each compression level. This measures how much headroom aggressive compression has and where it starts losing fixability; it does not by itself justify enabling aggressive mode as a default.

## Cross-level summary

| Level | Raw success | SLIMOUT success | Difference (SLIMOUT−raw) | 90% CI | Discordant (raw-only) | Token reduction | Net tokens |
| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: |
| conservative | 95.2% | 95.2% | 0.00 pts | -1.20 to 1.20 | 0 | 98% | +1,081,593 |
| balanced | 95.2% | 95.2% | 0.00 pts | -1.20 to 1.20 | 0 | 98% | +1,081,593 |
| aggressive | 95.2% | 95.2% | 0.00 pts | -1.20 to 1.20 | 0 | 98% | +1,081,593 |

## Equivalence per level (TOST ±5 points)

- **conservative**: demonstrated — Equivalent: the difference in task success is within ±5 points (90% CI -1.2 to 1.2, n=250).
- **balanced**: demonstrated — Equivalent: the difference in task success is within ±5 points (90% CI -1.2 to 1.2, n=250).
- **aggressive**: demonstrated — Equivalent: the difference in task success is within ±5 points (90% CI -1.2 to 1.2, n=250).

> Sample-size note: About 248 paired cases are needed to show equivalence within ±5 points at 80% power, assuming the arms disagree on 10% of cases.

## Per-tool reduction and retention by level

| Tool | n | Conservative red. | Balanced red. | Aggressive red. | Aggressive losses (raw-only) |
| --- | ---: | ---: | ---: | ---: | ---: |
| cargo | 13 | 69% | 69% | 69% | 0 |
| docker | 10 | 0% | 0% | 0% | 0 |
| eslint | 20 | 1% | 1% | 1% | 0 |
| generic | 20 | 95% | 95% | 95% | 0 |
| gha | 10 | 48% | 48% | 48% | 0 |
| git | 10 | 0% | 0% | 0% | 0 |
| go | 13 | 0% | 0% | 0% | 0 |
| gradle | 10 | 0% | 0% | 0% | 0 |
| k8s | 10 | 23% | 23% | 23% | 0 |
| maven | 10 | 0% | 0% | 0% | 0 |
| next | 4 | 25% | 25% | 25% | 0 |
| pm | 15 | 8% | 8% | 8% | 0 |
| pytest | 20 | 51% | 51% | 51% | 0 |
| terraform | 10 | 0% | 0% | 0% | 0 |
| tsc | 30 | 3% | 3% | 3% | 0 |
| vitest | 45 | 99% | 99% | 99% | 0 |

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
slimout commit: f0eae6ce0aee484512c971149dc1232b2e8a5808
benchmark version: 0.4.0
corpus version: corpus-1146-187e4f96
execution date: 2026-10-10T13:19:50.673Z
```
