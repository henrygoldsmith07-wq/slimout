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
