# SLIMOUT external-benchmark summary

> ## HONESTY BANNER
> Task sources: 2 independent, 0 internal/synthetic.
> Only the 2 independent task(s) support external claims; internal rows are shown for plumbing diagnostics only.

Generated: 2026-08-25T07:15:27.457Z
Seed: 0 | Frameworks: slimout-mini | Models: nvidia/nemotron-3-super-120b-a12b:free | Manifest: swebench-real-v1 @ 951aeaf032b2… | Host OS: windows

| Arm | n | Success rate | Wilson 95% CI | Mean tool calls | Mean wall ms | Mean in tok | Total $ |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: |
| raw | 2 | 0.0% | [0.0%, 65.8%] | 5.00 | 164613 | 28641 | 0.0000 |
| slimout | 2 | 0.0% | [0.0%, 65.8%] | 3.00 | 50436 | 20882 | 0.0000 |

## Net agent savings (primary metric)

**Net Agent Token Reduction = Σ agent input tokens with SLIMOUT ÷ without SLIMOUT.** Whole-run input tokens on both arms of identical tasks — the quantity actually billed. Compression percentages are not computed here.

- **Primary — Net Agent Token Reduction: 27.1%** (SLIMOUT 41,763 input tokens vs raw 57,282; ratio 0.729).
  Compression is reported separately as a diagnostic, never as the headline.
- Retry-adjusted: 15.5k tokens saved gross, plus 3 round trips avoided vs raw — net 130.7k saved.
- Cost-adjusted: Priced at gpt-4o (default) rates: raw $0.3382 vs SLIMOUT $0.1854 — saved $0.1528 per matched run set.
- Latency-adjusted: SLIMOUT averaged 50436ms vs raw 164613ms (3.26×); reduction adjusted to 88.4%.
- Success-adjusted: Savings counted only where both arms solved the task: 0 of 15.5k gross survives (0/2 pairs); SLIMOUT spent 0 input tokens on 0 pairs it failed.

Mean regression rate: not computable for this run (no failProbe baselines recorded).

Difference (slimout − raw): 0.0 points, paired TOST 90% CI [-150.0, 150.0] vs ±5 margin.
Verdict: **not-demonstrated** — Not demonstrated. No case differed between arms, but 2 pairs only bound the difference at ±150.0 points, which is wider than the ±5-point margin. More cases needed.
McNemar: No discordant pairs — no evidence of a difference either way.

> Equivalence wording follows src/equivalence.js: absence of a significant difference is NOT equivalence.

## Wins and failures (both directions reported)

Discordant pairs (arms disagreed): 0
- SLIMOUT regressions (raw succeeded, SLIMOUT failed): 0
- SLIMOUT wins (SLIMOUT succeeded, raw failed): 0
- Sample ids: (none)

## Independent judge

Judge `z-ai/glm-5.2:free` (provider: openrouter) judged 2 paired task(s).
- raw: correct 0, partial 0, incorrect 0, unverifiable 2
- slimout: correct 0, partial 0, incorrect 0, unverifiable 2
- judge-vs-harness agreement raw: 100% Wilson [34.2%, 100.0%] (n=2)
- judge-vs-harness agreement slimout: 100% Wilson [34.2%, 100.0%] (n=2)
- overall agreement: 100% Wilson [51.0%, 100.0%] (n=4)

## Coverage matrix

Total tasks: 2

| Dimension | Breakdown |
| --- | --- |
| language | js: 0, ts: 0, py: 2, rs: 0, go: 0, java: 0, kt: 0, c: 0, cpp: 0, rb: 0, other: 0 |
| os | linux: 2, macos: 2, windows: 2 |
| source.kind | independent: 2, internal-sample: 0 |
| difficulty | 1: 0, 2: 1, 3: 1, 4: 0, 5: 0 |
