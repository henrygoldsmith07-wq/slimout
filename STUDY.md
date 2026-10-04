# Study governance — frozen real-agent evidence

## Partitions (benchmark/study-partitions.json)

| Partition | Tasks | Rule |
|---|---|---|
| DEVELOPMENT | 4 × pallets/flask | May inform slimout changes; findings feed back freely |
| PILOT | 3 × astropy | Infrastructure verification only |
| LOCKED EVALUATION | remaining **1,017** | Never inspected, never tuned against |

A locked task that is ever inspected becomes contaminated: move its id out of
`locked_evaluation` in a NEW partition file version. Never silently keep it.

## Checkpoints

100 → 250 → 500 pairs, sampled deterministically from LOCKED only
(`--shuffle-seed`). Expansion happens because the checkpoint protocol says so,
never because "results looked close".

## Treatment freeze

Every stage writes `treatment-freeze.json`: slimout commit, package version,
PARSER_BEHAVIOR_VERSION, thresholds+riskModel hashes, model id/params,
system-prompt hash, harness version, manifest bundle hash + task count,
partitions snapshot. `artifacts-manifest.json` sha256-hashes every output file;
`verifyArtifactsManifest()` detects accidental regeneration.

## Primary endpoint & decision rule

Paired task success. Discordant pairs are the evidence; exact McNemar is the
test; non-inferiority margin default 5pp (`SLIMOUT_NI_MARGIN`). Compression %
and token totals are SECONDARY.

Conclusions (all acceptable):
- **A** Slimout materially reduces total agent tokens while preserving success within margin.
- **B** Tokens reduced but success harm exceeds margin → do not ship as default.
- **C** Evidence insufficient.

Not statistically significant is never reported as equivalent.

## Forensics without contamination

Discordant pairs get taxonomy classification + deep review at checkpoints,
but findings design the NEXT study version — they never touch the locked
treatment midstream. Confirmed compression-caused failures become regression
fixtures under `test/fixtures/compression-failures/`.

## Effective Context Reduction (primary efficiency metric)

Compression % is a vanity number: a compressor that drops the line the agent
needs looks excellent until the agent re-runs the command or asks for the
dropped text. The efficiency metric that matters counts both.

```
effectiveTokens(arm) =
    initial output tokens the agent received
  + tokens retrieved later through `slimout expand` / expand_reference
  + tokens of any Slimout-attributable rerun (a rerun's FULL output counts)

effectiveReduction% = 1 - effectiveTokens(slimout) / tokens(raw)
```

Both arms are accounted identically: a raw-arm rerun costs its full output too.
A rerun is **Slimout-attributable** when it follows a recovery request or an
expansion-unavailable fallback (recorded as `expandUnavailable`, charged as a
rerun-equivalent so the cost is never silently dropped); a plain task retry is
charged to whichever arm ran it under the same rule in both arms.

Implementation: `benchmark/study-metrics.js` (`effectiveTokens`,
`aggregateArm`, `compareArms`). It reads the `.slimout/stats.json` rows the
CLI records (`commands` entries with `rawChars`, `emittedChars`,
`expandedChars`, `expansionRequests`, `reruns`, `effectiveChars`) through one
reader (`readStatsRows`) and nothing else.

Secondary metrics recorded per task and aggregated: total agent input tokens,
total output tokens, tool calls, retries, wall-clock time, cost (via
`benchmark/cost.js`), raw-output recovery requests, % of tasks requiring
expansion, and the amount of expanded content retrieved.

## Infrastructure-failure exclusions

Provider rate limits, provider outages, malformed provider responses and
harness crashes (`benchmark/study-metrics.js` `EXCLUSION_CODES`) are **excluded
with a recorded reason, never classified as task failures**. They say nothing
about whether compression preserved task-solvable information. Rules:

- both arms apply identical exclusion rules;
- a task excluded in either arm leaves the **paired** comparison, so the
  denominator stays honest in both directions;
- every aggregate reports exclusion counts and reasons;
- `classifyInfraFailure` is conservative: anything it does not recognise runs
  as a real task outcome, and a task that simply failed to solve is never
  excluded.
