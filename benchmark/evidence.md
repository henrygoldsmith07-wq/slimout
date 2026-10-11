# SLIMOUT evidence audit — what can actually be claimed

Generated: 2026-10-11T20:08:25.467Z
slimout commit: 6efa8efab3e1628b7d912287c774a68139d6d555
benchmark version: 0.4.0
corpus version: corpus-1146-187e4f96
operating system: Windows_NT 10.0.19045 x64
node: v24.19.0

## Corpus inventory (provenance-separated)

| Kind | Provenance | Count | Usable as real-world evidence? |
| --- | --- | ---: | --- |
| Agent tasks (paired) | synthetic | 300 | no — regression guard only |
| Fixture cases (precondition) | synthetic | 5 | no — regression guard only |
| Tool-output logs | captured | 762 | yes, but far below target (0/200 CI-log target) |
| Tool-output logs | adversarial | 14 | no — stress inputs, not measurements |
| Tool-output logs | synthetic | 29 | no — regression guard only |
| Real agent tasks | captured | 0 | **the gap that blocks the headline claim** |

> Synthetic and adversarial data are never counted as real-world corpus evidence. The 762 captured-real outputs are genuine command output with per-item provenance (sha256/host/command); captured volume is grown continuously via `benchmark/grow-corpus.cjs` toward the coverage targets below.

## Task success (synthetic paired benchmark)

- Paired tasks: **300** (deterministic seed, extensible: `--count=500`)
- Raw success rate: **97.0%** (291/300, Wilson 90% CI 94.4–98.4)
- SLIMOUT success rate: **97.0%** (291/300, Wilson 90% CI 94.4–98.4)
- Paired difference (SLIMOUT − raw): **0.00 points**, 90% CI -1.00 to 1.00
- Discordant pairs: **0** (0 raw-only, 0 SLIMOUT-only)
- Equivalence (TOST, ±5 points): **demonstrated**

### Net agent savings (primary metric)

**Net Agent Token Reduction = Σ agent input tokens with SLIMOUT ÷ Σ agent input tokens without SLIMOUT.** Reported in preference to compression %: a filter can shrink a string by 95% and still make the agent more expensive via retries, extra output tokens, or lost task success. The four adjustments below test whether the savings survive each of those failure modes.

- **Primary — Net Agent Token Reduction: 97.5%** (SLIMOUT 31,029 input tokens vs raw 1,256,853; ratio 0.025).
  Compression is reported separately as a diagnostic, never as the headline.
- Retry-adjusted: 1225.8k tokens saved gross with no additional round trips.
- Cost-adjusted: Priced at gpt-4o (default) rates: raw $3.1421 vs SLIMOUT $0.0776 — saved $3.0646 per matched run set.
- Latency-adjusted: SLIMOUT averaged 1.44ms vs raw 25ms (17.30×); reduction adjusted to 1687.1%. Timers measure needle-check time (raw) vs filter time (SLIMOUT), not agent wall clock, not whole-agent wall clock.
- Success-adjusted: Savings counted only where both arms solved the task: 1168.4k of 1225.8k gross survives (291/300 pairs); SLIMOUT spent 0 input tokens on 0 pairs it failed.

> Scope: this section measures tool-result tokens (a paired proxy for whole-run input). True end-to-end input tokens, provider costs and wall clock are recorded per-run by the external-eval harness; until that runs at scale, no end-to-end net figure is claimed.

- Tool-token reduction across the run (diagnostic only): **98%** (1,256,853 → 31,029 tokens)

> These are needle-retention results on generated output shaped like real tool output. They demonstrate the parsers do not lose fix-critical lines at scale — they are NOT task success by a live model on a real repository.

## Information retention (per-field accuracy)

| Field | Retention | Cases with field |
| --- | ---: | ---: |
| filename | 37% | 678 |
| path | 19% | 111 |
| line number | 12% | 179 |
| column | 9% | 165 |
| VS-style positional ref | 80% | 541 |
| error type | 95% | 646 |
| failed test name | 100% | 16 |
| expected value | 27% | 23 |
| actual value | 7% | 13 |
| relevant stack frame | 12% | 54 |
| exit status | 100% | 21 |
| command | 50% | 110 |
| warning type | 32% | 59 |
| root-cause context | 26% | 21 |
| actionable remediation clues | 3% | 97 |

> Failure-relevant field retention: error type 95%, failed test name 100%, exit status 100%. All of error_type, failed_test_name, exit_status clear the >= 95% gate. Filename/line/stack percentages are lower because passing-noise filenames and internal frames are intentionally collapsed - see `benchmark/retention-fields.md` for the per-parser breakdown.

## Failure corpus (raw succeeds, SLIMOUT fails)

- Confirmed SLIMOUT-caused failures: **0** (empty on the synthetic corpus — expected, since fixtures were written alongside the parsers)
- Unresolved failure categories: none recorded yet; the taxonomy (`benchmark/failure-corpus.js`) covers filename lost, context removed, incorrect deduplication, parser bug, stack over-compression, ordering changed, warning removed, malformed transformation, unknown

## Disagreement forensics

- Workups: **2** | causes:
  - model randomness: 2

## Competitor comparison (RAW vs Slimout vs Rust Token Killer)

- Entries measured: 795 | rust rtk n/a via its documented `rtk log` stdin path
- Median token reduction: slimout 0.0% vs rtk n/a%
- **Failure-identity retention: slimout 100.0% vs rtk n/a** — compression that cannot name the failing test cannot fix it.
- Stack-frame retention: slimout 75.4% vs rtk n/a.
- Full per-category table with Wilson CIs and latency: `benchmark/competitor.md`. Memory parity across a JS library call and a Rust binary is reported as out of scope, not estimated.

## Precondition harness (fixture pairs)

| Arm | Success | 90% CI (Wilson) |
| --- | ---: | --- |
| raw | 5/5 | 56.6%–100.0% |
| slimout | 5/5 | 56.6%–100.0% |

- Difference (SLIMOUT − raw): **0.0 points**, 90% CI -60.0 to 60.0
- Equivalence (TOST, ±5 points): **NOT demonstrated**
- No discordant pairs — no evidence of a difference either way.

> A significance test is not an equivalence test. "No significant difference" and "equivalent" are different claims, and with small n only the first is even reachable.

## Agent-task corpus status

### Real-agent pipeline (frozen SWE-bench manifest, rtk-mini, independent judge)

- Manifest: `swebench-real-v1` @ 951aeaf032b2… | agent model(s): nvidia/nemotron-3-ultra-550b-a55b
- Runs recorded: 64 (raw n=32, slimout n=32) | judged pairs: 32 (32 verdict file(s) on disk)

| Metric | RAW | SLIMOUT | Δ |
| --- | ---: | ---: | ---: |
| Task success | 12.5% (4/32) | 6.3% (2/32) | -6.3pp |
| Input tokens/task | 137802 | 104532 | -33270.0 (-24.1%) |
| Output tokens/task | 502 | 442 | -60.0 (-12.0%) |
| Cost/task | $0.0000 | $0.0000 | $0.0000 (n/a) |
| Agent turns (tool calls) | 6.88 | 6.47 | -0.4 (-6.0%) |
| Retries/task | 1.22 | 1.38 | +0.2 |
| Time/task (ms) | 69631 | 71939 | +2308.0 ms (+3.3%) |
- Paired verdict at this scale: **not-demonstrated** — pilot-scale, not a claim.

```
Agent-task corpus: Empty captured corpus: 0 entries. Nothing here can be reported as a measurement.
  Reportable: no
    - 0 entries; the claim needs at least 1000.
    - 0 tool(s) covered; at least 8 needed, or the result only describes the tools that were tested.
    - 0 repo(s); at least 5 needed so the result is not one codebase's habits.
CI corpus: Empty captured corpus: 0 entries. Nothing here can be reported as a measurement.
  Reportable: no
    - 0 entries; the claim needs at least 200.
    - 0 tool(s) covered; at least 8 needed, or the result only describes the tools that were tested.
    - 0 repo(s); at least 5 needed so the result is not one codebase's habits.
Statistics: About 248 paired cases are needed to show equivalence within ±5 points at 80% power, assuming the arms disagree on 10% of cases.
```

## Verdict

```
Cannot make the headline claim yet:
  - The corpus is synthetic. Reduction on generated fixtures is not evidence about real tool output.
  - Task-success equivalence is not demonstrated. No case differed between arms, but 5 pairs only bound the difference at ±60.0 points, which is wider than the ±5-point margin. More cases needed.
  Sample: 5 pairs. About 248 paired cases are needed to show equivalence within ±5 points at 80% power, assuming the arms disagree on 10% of cases.
```

Required sample: About 248 paired cases are needed to show equivalence within ±5 points at 80% power, assuming the arms disagree on 10% of cases.

## Claims currently supported

1. **Net agent token reduction on synthetic corpora (tool-token proxy)** (n=300): 97.5% net agent token reduction across 300 paired synthetic tasks with no additional task failures, tokenizer-measured and reproducible from committed seeds. Compression % is reported only as a diagnostic beneath it.
2. **Failure-relevant field retention (error_type, failed_test_name, exit_status)** (n=646): all three failure-relevant fields retain at least 95% of their occurrences across the labeled corpus (error type 95%, failed test name 100%, exit status 100%).

## Claims NOT yet supported

1. **Critical-line retention on synthetic corpora**: not measured in this run (source absent)

## Risk-model calibration

Shipped model: trained 2026-10-10T13:13:01.593Z, 26 positive / 1310 negative rows.

| Metric | Value | Meaning |
| --- | ---: | --- |
| Holdout AUC | 1.000 | ranking only — not a probability |
| AUC 95% bootstrap CI | 1.000–1.000 (COLLAPSED — see below) | resampling uncertainty |
| Brier score | 0.0000 | mean squared probability error; 0.25 = coin flip |
| Brier skill vs base rate | 0.9992 | 1 = perfect, 0 = no better than the base rate |
| Expected calibration error | 0.0004 | gap between predicted and observed, 10 bins |
| Holdout composition | 4 pos / 397 neg | the denominator behind every rate above |

Limitations carried by the artifact:

- only 4 positive sample(s); ranking metrics are unstable and intervals are wide
- with 4 positive(s) a perfect AUC cannot be distinguished from a lucky split; treat it as untested, not as proven
- thresholds were not selected on this data; treat the curve as descriptive, not optimised

## Engineering posture (gated in CI, not measured in this run)

The following are properties of the test suite and CI matrix rather than numbers produced by this evidence run, so they are stated here instead of being reported as measurements.

- **Robustness**: the pathological-input suite (100k-line logs, 10MB single lines, broken ANSI, invalid UTF-8, Windows/Unix paths, nested causes, interleaved workers, truncated messages) asserts no hangs and no lost needles, and previously caught two real bugs (catastrophic regex backtracking; ANSI stripping that ate the first letter after a broken escape).
- **Cross-platform**: path parsing, line endings, config discovery, shell-wrapper detection and exit-code passthrough are exercised on the Node 18/22 × Linux/macOS/Windows CI matrix.
- **Statistical machinery**: TOST equivalence testing, exact McNemar, Wilson intervals and sample-size planning are unit-tested independently of this run.

## Claims NOT yet supported

1. **Task-success equivalence on real agent work** — the pipeline has RUN at pilot scale (see real-agent section above), but equivalence needs ≥248 paired runs of a live model on real repositories; the frozen 1,024-task study is preregistered and pending execution at full scale.
2. **Reduction numbers across real tool output at scale** — 762 captured-real outputs exist today (grown from an initial 6); targets remain 200 CI logs across ≥8 tools and ≥5 repos plus third-party fixture weighting.
3. **End-to-end Net Agent Token Reduction on live agent runs** — the metric machinery exists (`src/net-savings.js`, wired into `paired.js` and `external-eval` compareArms: retry/cost/latency/success-adjusted), but no live-agent corpus large enough to report it has been executed.
4. **Model-capability differences** — the tiered provider registry (frontier/medium/small) is built, but no live multi-model comparison has been run.
5. **Adaptive compression as default** — `src/adaptive.js` walks a per-call confidence ladder (aggressive → balanced → conservative → passthrough) using criticalCoverage + failure-relevant fieldRetention; acceptance bars are LEARNED by `benchmark/thresholds.js` under a zero-critical-loss constraint over this corpus and committed with provenance in `src/thresholds.json`. Learned on synthetic + fixture corpora; re-learning against captured-real output remains open.

## Limitations

- Every success metric here is needle retention on generated output — a necessary precondition for the product claim, nowhere near sufficient for it.
- Fixtures were written by the same people as the parsers; adversarial corpus entries narrow but do not close that gap.
- Retry detection is lexical and under-counts silent re-runs.
- Latency figures measure filter time only, not end-to-end agent turns.
- The risk model is trained on a few dozen positive events. A perfect AUC at that sample size cannot be distinguished from a lucky split, so the ranking metrics are reported with a bootstrap interval and calibration metrics rather than alone.
