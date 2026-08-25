# SLIMOUT external-benchmark summary

> ## HONESTY BANNER
> Task sources: 32 independent, 0 internal/synthetic.
> Only the 32 independent task(s) support external claims; internal rows are shown for plumbing diagnostics only.

Generated: 2026-08-25T18:12:35.341Z
Seed: 0 | Frameworks: slimout-mini | Models: nvidia/nemotron-3-ultra-550b-a55b | Manifest: swebench-real-v1 @ 951aeaf032b2… | Host OS: windows

| Arm | n | Success rate | Wilson 95% CI | Mean tool calls | Mean wall ms | Mean in tok | Total $ |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: |
| raw | 32 | 12.5% | [5.0%, 28.1%] | 6.88 | 69631 | 137802 | 0.0000 |
| slimout | 32 | 6.3% | [1.7%, 20.1%] | 6.47 | 71939 | 104532 | 0.0000 |

## Net agent savings (primary metric)

**Net Agent Token Reduction = Σ agent input tokens with SLIMOUT ÷ without SLIMOUT.** Whole-run input tokens on both arms of identical tasks — the quantity actually billed. Compression percentages are not computed here.

- **Primary — Net Agent Token Reduction: 24.1%** (SLIMOUT 3,345,022 input tokens vs raw 4,409,663; ratio 0.759).
  Compression is reported separately as a diagnostic, never as the headline.
- Retry-adjusted: 1064.6k tokens saved gross; 5 extra round trips cost 691.5k — net 373.1k saved.
- Cost-adjusted: Priced at gpt-4o (default) rates: raw $11.1847 vs SLIMOUT $8.5041 — saved $2.6805 per matched run set.
- Latency-adjusted: SLIMOUT averaged 71939ms vs raw 69631ms (0.97×); reduction adjusted to 23.4%.
- Success-adjusted: Savings counted only where both arms solved the task: 68.3k of 1064.6k gross survives (2/32 pairs); SLIMOUT spent 290.4k input tokens on 2 pairs it failed.

Mean regression rate: not computable for this run (no failProbe baselines recorded).

Difference (slimout − raw): -6.3 points, paired TOST 90% CI [-13.3, 0.8] vs ±5 margin.
Verdict: **not-demonstrated** — Not demonstrated. SLIMOUT may be worse by up to 13.3 points, beyond the 5-point margin.
McNemar: No significant difference (exact McNemar p=0.5000). This is not equivalence — see the TOST result.

> Equivalence wording follows src/equivalence.js: absence of a significant difference is NOT equivalence.

## Wins and failures (both directions reported)

Discordant pairs (arms disagreed): 2
- SLIMOUT regressions (raw succeeded, SLIMOUT failed): 2 — failure modes: no-fix 2
- SLIMOUT wins (SLIMOUT succeeded, raw failed): 0
- Sample ids: undefined:slimout:undefined, undefined:slimout:undefined

## Independent judge

Judge `nvidia/llama-3.3-nemotron-super-49b-v1.5` (provider: nvidia) judged 32 paired task(s).
- raw: correct 5, partial 0, incorrect 12, unverifiable 15
- slimout: correct 2, partial 0, incorrect 12, unverifiable 18
- judge-vs-harness agreement raw: 78% Wilson [61.2%, 89.0%] (n=32)
- judge-vs-harness agreement slimout: 94% Wilson [79.9%, 98.3%] (n=32)
- overall agreement: 86% Wilson [75.4%, 92.4%] (n=64)

## Coverage matrix

Total tasks: 32

| Dimension | Breakdown |
| --- | --- |
| language | js: 0, ts: 0, py: 32, rs: 0, go: 0, java: 0, kt: 0, c: 0, cpp: 0, rb: 0, other: 0 |
| os | linux: 32, macos: 32, windows: 32 |
| source.kind | independent: 32, internal-sample: 0 |
| difficulty | 1: 5, 2: 9, 3: 11, 4: 6, 5: 1 |


## Effective agent-token reduction (primary metric)

`1 − (slimout total input+output tokens / raw total input+output tokens), all turns included`

- Pairs evaluated: **0** (verdict needs ≥8) → verdict: **insufficient-pairs**
- Total tokens — RAW: 0 · SLIMOUT: 0 · reduction: **—**
- Mean per-pair reduction: —
- Tokens per SOLVED task — raw: — · slimout: —
- Behavior cost — more turns: 0 · more tool calls: 0 · more retries: 0

_Compression % is now a supporting metric; this table decides success._