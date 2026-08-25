# SLIMOUT external-benchmark summary

> ## HONESTY BANNER
> Task sources: 32 independent, 0 internal/synthetic.
> Only the 32 independent task(s) support external claims; internal rows are shown for plumbing diagnostics only.

Generated: 2026-08-25T13:12:20.179Z
Seed: 0 | Frameworks: slimout-mini | Models: nvidia/nemotron-3-super-120b-a12b | Manifest: swebench-real-v1 @ 951aeaf032b2… | Host OS: windows

| Arm | n | Success rate | Wilson 95% CI | Mean tool calls | Mean wall ms | Mean in tok | Total $ |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: |
| raw | 32 | 0.0% | [0.0%, 10.7%] | 6.97 | 91330 | 105115 | 0.0000 |
| slimout | 32 | 0.0% | [0.0%, 10.7%] | 6.72 | 119735 | 122989 | 0.0000 |

## Net agent savings (primary metric)

**Net Agent Token Reduction = Σ agent input tokens with SLIMOUT ÷ without SLIMOUT.** Whole-run input tokens on both arms of identical tasks — the quantity actually billed. Compression percentages are not computed here.

- **Primary — Net Agent Token Reduction: -17.0%** (SLIMOUT 3,935,659 input tokens vs raw 3,363,686; ratio 1.170).
  Compression is reported separately as a diagnostic, never as the headline.
- Retry-adjusted: -572.0k tokens saved gross, plus 2 round trips avoided vs raw — net -360.9k saved.
- Cost-adjusted: Priced at gpt-4o (default) rates: raw $8.5376 vs SLIMOUT $9.9878 — LOST $1.4502 per matched run set.
- Latency-adjusted: SLIMOUT averaged 119735ms vs raw 91330ms (0.76×); reduction adjusted to -13.0%.
- Success-adjusted: Savings counted only where both arms solved the task: 0 of -572.0k gross survives (0/32 pairs); SLIMOUT spent 0 input tokens on 0 pairs it failed.

Mean regression rate: not computable for this run (no failProbe baselines recorded).

Difference (slimout − raw): 0.0 points, paired TOST 90% CI [-9.4, 9.4] vs ±5 margin.
Verdict: **not-demonstrated** — Not demonstrated. No case differed between arms, but 32 pairs only bound the difference at ±9.4 points, which is wider than the ±5-point margin. More cases needed.
McNemar: No discordant pairs — no evidence of a difference either way.

> Equivalence wording follows src/equivalence.js: absence of a significant difference is NOT equivalence.

## Wins and failures (both directions reported)

Discordant pairs (arms disagreed): 0
- SLIMOUT regressions (raw succeeded, SLIMOUT failed): 0
- SLIMOUT wins (SLIMOUT succeeded, raw failed): 0
- Sample ids: (none)

## Independent judge

Judge `nvidia/llama-3.3-nemotron-super-49b-v1.5` (provider: nvidia) judged 32 paired task(s).
- raw: correct 6, partial 1, incorrect 12, unverifiable 13
- slimout: correct 7, partial 1, incorrect 12, unverifiable 12
- judge-vs-harness agreement raw: 81% Wilson [64.7%, 91.1%] (n=32)
- judge-vs-harness agreement slimout: 78% Wilson [61.2%, 89.0%] (n=32)
- overall agreement: 80% Wilson [68.3%, 87.7%] (n=64)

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