# SLIMOUT paired benchmark — raw vs SLIMOUT (large synthetic corpus)

Generated: 2026-09-28T13:47:43.356Z
SLIMOUT commit: 25111122f1df2d9d00e92ea40d9889eb3ae856e4
Benchmark version: 0.4.0
Corpus version: corpus-1146-4b00ddbc
Operating system: Windows_NT 10.0.19045 x64
Node: v24.19.0
Tokenizer: o200k_base

> **Synthetic corpus — not real-world evidence.** This benchmark measures needle retention on generated outputs shaped like real tool output. See `benchmark/evidence.md` for the real corpus status. Synthetic retention is a regression guard, never a claim about production.

## Summary

- Tasks: **300** (provenance: synthetic, deterministic seed)
- Raw success rate: **97.0%** (291/300, Wilson 90% CI 94.4–98.4)
- SLIMOUT success rate: **97.0%** (291/300, Wilson 90% CI 94.4–98.4)
- Paired difference (SLIMOUT − raw): **0.00 points**, 90% CI -1.00 to 1.00
- Discordant pairs: **0** (0 raw-only, 0 SLIMOUT-only)
- Equivalence (TOST, ±5 points): **demonstrated** — Equivalent: the difference in task success is within ±5 points (90% CI -1.0 to 1.0, n=300).
- No discordant pairs — no evidence of a difference either way.

### Net agent savings (primary metric)

> **Net Agent Token Reduction** — Σ agent input tokens with SLIMOUT ÷ Σ agent input tokens without SLIMOUT — is the headline number. Compression % is a string property; this is a run property. Adjustments below ask whether the savings survive retries, dollars, latency and task success.

- **Primary — Net Agent Token Reduction: 97.5%** (SLIMOUT 30,803 input tokens vs raw 1,256,853; ratio 0.025).
  Compression is reported separately as a diagnostic, never as the headline.
- Retry-adjusted: 1226.0k tokens saved gross with no additional round trips.
- Cost-adjusted: Priced at gpt-4o (default) rates: raw $3.1421 vs SLIMOUT $0.0770 — saved $3.0651 per matched run set.
- Latency-adjusted: SLIMOUT averaged 13ms vs raw 45ms (3.39×); reduction adjusted to 330.8%. Timers measure needle-check time (raw) vs filter time (SLIMOUT), not agent wall clock, not whole-agent wall clock.
- Success-adjusted: Savings counted only where both arms solved the task: 1168.7k of 1226.0k gross survives (291/300 pairs); SLIMOUT spent 0 input tokens on 0 pairs it failed.

> Scope caveat: this harness measures tool-result tokens and filter time — a paired proxy for whole-run input, used as a CI regression gate. End-to-end agent-run numbers (real usage tokens, provider costs, wall clock) come from the external-eval harness.

- Token reduction (diagnostic): **98%** (raw 1,256,853 → SLIMOUT 30,803 tokens, saved 1,226,050 tokens, $3.07 at GPT-4o)
- Economics (net): Saved 1226.0k tokens with no additional retries. (extra retries: 0, net profitable)
- Avg latency: raw 44.88ms, SLIMOUT 13.24ms

> Required sample for ±5 points at 80% power: About 248 paired cases are needed to show equivalence within ±5 points at 80% power, assuming the arms disagree on 10% of cases.

## Per-tool retention

| Tool | n | Raw success | SLIMOUT success | Avg token reduction | Discordant |
| --- | ---: | ---: | ---: | ---: | ---: |
| cargo | 15 | 100% | 100% | 69% | 0 |
| docker | 12 | 100% | 100% | 0% | 0 |
| eslint | 24 | 100% | 100% | 3% | 0 |
| generic | 24 | 100% | 100% | 45% | 0 |
| gha | 12 | 100% | 100% | 48% | 0 |
| git | 12 | 100% | 100% | 0% | 0 |
| go | 15 | 100% | 100% | 0% | 0 |
| gradle | 12 | 100% | 100% | 0% | 0 |
| k8s | 12 | 100% | 100% | 23% | 0 |
| maven | 12 | 100% | 100% | 0% | 0 |
| next | 6 | 100% | 100% | 25% | 0 |
| pm | 18 | 100% | 100% | 4% | 0 |
| pytest | 24 | 100% | 100% | 52% | 0 |
| terraform | 12 | 100% | 100% | 0% | 0 |
| tsc | 36 | 92% | 92% | 3% | 0 |
| vitest | 54 | 89% | 89% | 99% | 0 |

## Failure corpus (raw succeeds, SLIMOUT fails)

> **No failures** — in this synthetic run, every case fixable from raw was also fixable from SLIMOUT output. The failure corpus is empty for this run (expected for synthetic shaped like parsers were built for).

## Provenance

```
slimout commit: 25111122f1df2d9d00e92ea40d9889eb3ae856e4
benchmark version: 0.4.0
corpus version: corpus-1146-4b00ddbc
repository commit: 25111122f1df2d9d00e92ea40d9889eb3ae856e4
operating system: Windows_NT 10.0.19045 x64
node: v24.19.0
execution date: 2026-09-28T13:47:43.356Z
```

## Reproducibility

```bash
node benchmark/paired.js --count=300 --seed=12648430  # deterministic
node benchmark/paired.js --count=500 --seed=12648430  # scale to 500+
```
