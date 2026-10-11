# SLIMOUT paired benchmark — raw vs SLIMOUT (large synthetic corpus)

Generated: 2026-10-10T13:19:36.376Z
SLIMOUT commit: f0eae6ce0aee484512c971149dc1232b2e8a5808
Benchmark version: 0.4.0
Corpus version: corpus-1146-187e4f96
Operating system: Windows_NT 10.0.19045 x64
Node: v24.19.0
Tokenizer: o200k_base

> **Synthetic corpus — not real-world evidence.** This benchmark measures needle retention on generated outputs shaped like real tool output. See `benchmark/evidence.md` for the real corpus status. Synthetic retention is a regression guard, never a claim about production.

## Summary

- Tasks: **250** (provenance: synthetic, deterministic seed)
- Raw success rate: **95.2%** (238/250, Wilson 90% CI 91.8–97.2)
- SLIMOUT success rate: **95.2%** (238/250, Wilson 90% CI 91.8–97.2)
- Paired difference (SLIMOUT − raw): **0.00 points**, 90% CI -1.20 to 1.20
- Discordant pairs: **0** (0 raw-only, 0 SLIMOUT-only)
- Equivalence (TOST, ±5 points): **demonstrated** — Equivalent: the difference in task success is within ±5 points (90% CI -1.2 to 1.2, n=250).
- No discordant pairs — no evidence of a difference either way.

### Net agent savings (primary metric)

> **Net Agent Token Reduction** — Σ agent input tokens with SLIMOUT ÷ Σ agent input tokens without SLIMOUT — is the headline number. Compression % is a string property; this is a run property. Adjustments below ask whether the savings survive retries, dollars, latency and task success.

- **Primary — Net Agent Token Reduction: 97.6%** (SLIMOUT 26,294 input tokens vs raw 1,107,887; ratio 0.024).
  Compression is reported separately as a diagnostic, never as the headline.
- Retry-adjusted: 1081.6k tokens saved gross with no additional round trips.
- Cost-adjusted: Priced at gpt-4o (default) rates: raw $2.7697 vs SLIMOUT $0.0657 — saved $2.7040 per matched run set.
- Latency-adjusted: SLIMOUT averaged 1.94ms vs raw 36ms (18.42×); reduction adjusted to 1798.4%. Timers measure needle-check time (raw) vs filter time (SLIMOUT), not agent wall clock, not whole-agent wall clock.
- Success-adjusted: Savings counted only where both arms solved the task: 1044.1k of 1081.6k gross survives (238/250 pairs); SLIMOUT spent 0 input tokens on 0 pairs it failed.

> Scope caveat: this harness measures tool-result tokens and filter time — a paired proxy for whole-run input, used as a CI regression gate. End-to-end agent-run numbers (real usage tokens, provider costs, wall clock) come from the external-eval harness.

- Token reduction (diagnostic): **98%** (raw 1,107,887 → SLIMOUT 26,294 tokens, saved 1,081,593 tokens, $2.70 at GPT-4o)
- Economics (net): Saved 1081.6k tokens with no additional retries. (extra retries: 0, net profitable)
- Avg latency: raw 35.68ms, SLIMOUT 1.94ms

> Required sample for ±5 points at 80% power: About 248 paired cases are needed to show equivalence within ±5 points at 80% power, assuming the arms disagree on 10% of cases.

## Per-tool retention

| Tool | n | Raw success | SLIMOUT success | Avg token reduction | Discordant |
| --- | ---: | ---: | ---: | ---: | ---: |
| cargo | 13 | 100% | 100% | 69% | 0 |
| docker | 10 | 100% | 100% | 0% | 0 |
| eslint | 20 | 100% | 100% | 1% | 0 |
| generic | 20 | 100% | 100% | 39% | 0 |
| gha | 10 | 100% | 100% | 48% | 0 |
| git | 10 | 100% | 100% | 0% | 0 |
| go | 13 | 100% | 100% | 0% | 0 |
| gradle | 10 | 100% | 100% | 0% | 0 |
| k8s | 10 | 100% | 100% | 23% | 0 |
| maven | 10 | 100% | 100% | 0% | 0 |
| next | 4 | 100% | 100% | 25% | 0 |
| pm | 15 | 100% | 100% | 4% | 0 |
| pytest | 20 | 100% | 100% | 51% | 0 |
| terraform | 10 | 100% | 100% | 0% | 0 |
| tsc | 30 | 77% | 77% | 4% | 0 |
| vitest | 45 | 89% | 89% | 99% | 0 |

## Failure corpus (raw succeeds, SLIMOUT fails)

> **No failures** — in this synthetic run, every case fixable from raw was also fixable from SLIMOUT output. The failure corpus is empty for this run (expected for synthetic shaped like parsers were built for).

## Provenance

```
slimout commit: f0eae6ce0aee484512c971149dc1232b2e8a5808
benchmark version: 0.4.0
corpus version: corpus-1146-187e4f96
repository commit: f0eae6ce0aee484512c971149dc1232b2e8a5808
operating system: Windows_NT 10.0.19045 x64
node: v24.19.0
execution date: 2026-10-10T13:19:36.376Z
```

## Reproducibility

```bash
node benchmark/paired.js --count=300 --seed=12648430  # deterministic
node benchmark/paired.js --count=500 --seed=12648430  # scale to 500+
```
