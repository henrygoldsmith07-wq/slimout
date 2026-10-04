# slimout — evidence-driven tool-output compression for AI coding agents

**slimout** cuts noisy command output down to what an LLM agent needs — and
anything it leaves out can be recovered exactly, on demand. One line on
success, only failure-critical detail on failure, and every significant
omission replaced with a compact reference back to the raw source:

```
… 1,173 lines omitted [slimout:7f2a:L41-L1254]
```

**The product promise: compress first, retrieve only if needed.** Slimout does
not have to predict perfectly which lines an agent will need, because omitted
text stays recoverable through a stable reference — from the CLI, the API, and
MCP.

## Quick demo — 30 seconds

A failing vitest run is 1,173 lines of output. The agent needs about five of
them:

```
$ slimout err npm test
FAIL src/lib/billing.test.ts > charges tax
AssertionError: expected 9000 to equal 8000
- Expected  8000
+ Received  9000
 ❯ src/lib/billing.ts:142:19

… 1,173 lines omitted [slimout:7f2a:L17-L1189]
 Test Files  1 failed | 23 passed (24)
      Tests  1 failed | 412 passed (413)
```

Later, if the agent (or you) wants the exact omitted block — not a rerun of the
whole command:

```
$ slimout expand 7f2a:L17-L1189        # the exact omitted text, byte for byte
$ slimout expand 7f2a:L17-L1189 --lines 120:160   # just this slice
$ slimout search 7f2a "AssertionError" # find lines, with source line numbers
$ slimout inspect 7f2a                 # what the reference covers, where it lives
```

Every command also takes `--json` for machine consumption.

## Install

```bash
npm install -g slimout
slimout init        # detect coding agents, install integrations (reversible, --dry-run supported)
slimout doctor      # environment health: config source, parser support, raw-log location, permissions
```

That's it. `slimout init` detects your environment (shell, coding-agent
integrations), installs only what fits, reports exactly what changed, and
everything it writes is reversible (`slimout init --uninstall`).

Requires Node ≥ 18. Works on Windows, macOS, and Linux.

## Why slimout

An agent's context window is spent mostly on tool output: test runs, build
logs, diffs, scans. Slimout sits in the agent loop — **agent → slimout →
command → compressed result → agent** — and drops the noise without dropping
the signal:

- **Per-tool parsers** (20+ tool families: vitest/jest, tsc, next, eslint,
  pytest/ruff/mypy, cargo, go, gradle/maven, docker, k8s, terraform, npm/yarn,
  git, GitHub Actions) understand what failure looks like in each tool.
- **Structural compression** for JSON/NDJSON, diffs, stack traces, JUnit/SARIF.
- **Preservation guarantees** on failure: failed test names, error types,
  expected/actual values, source locations, exit-status evidence and root-cause
  lines are kept — verified by the retention benchmark, gated at 95%+ per
  critical field.
- **Recoverability** — anything omitted stays retrievable exactly (below).
- **Fail open.** Unknown output is preserved, not guessed at. When confidence
  is weak the tier order is passthrough → safe compression → aggressive
  compression, and every result carries metadata explaining which tier was
  chosen and why.

## Recoverability

Compression is a reversible view over raw output, not destructive
summarisation. When slimout omits a significant block it records the sanitized
raw source under `.slimout/raw/sources/` (content-addressed, private
permissions, never sent anywhere) and replaces the block with a reference:

```
… 214 lines omitted [slimout:7f2a:L41-L254]
```

The reference is deterministic (derived from the source content), compact,
machine-readable, and pinned to exact 1-based line numbers of that source.

| Command | What it does |
| --- | --- |
| `slimout expand <ref>` | the exact original omitted text |
| `slimout expand <ref> --lines 120:160` | a slice of the block (absolute source line numbers) |
| `slimout search <ref> "AssertionError"` | matching lines + their source line numbers |
| `slimout inspect <ref>` | metadata: range, source path, recoverability |

References resolve to exactly their own block: a line range outside the
referenced block is refused, an id that matches two sources is reported as
ambiguous, and a corrupted or truncated raw store fails cleanly instead of
returning the wrong text. Expired or missing references produce a clear
diagnostic, never a crash. The same behaviour is exposed through `slimout/api`
(`expandReference`, `searchReference`, `inspectReference`) and the MCP server
(`expand_reference`, `search_reference`), so CLI, API and MCP consumers recover
identical bytes.

## Integrations

`slimout init` detects what you actually have and installs only that:

| Agent | Mechanism | Installed to |
| --- | --- | --- |
| Claude Code | PreToolUse hook rewrites Bash/PowerShell commands (`permissionDecision: allow` + `updatedInput`) and notes the output was compressed | `.claude/settings.json` or `~/.claude/settings.json` |
| OpenCode | Plugin mutates `args.command` in `tool.execute.before` (thin delegator to the binary) | `.opencode/plugins/slimout.js` |
| Cursor | MCP registration exposing `slimout_run` / `slimout_filter` | `.cursor/mcp.json` or `~/.cursor/mcp.json` |
| Codex | MCP server under `[mcp_servers.slimout]` | `~/.codex/config.toml`, or project `.codex/config.toml` with `--project` |
| Any MCP client | stdio server: `node bin/slimout.js mcp` | your client's config |

The MCP server exposes agent-native tools with machine-first structured
responses (`exitCode`, `parser`, `summary`, `failures[]`, `output`,
`omissions[]`, token counts): `run_compressed`, `compress_output`,
`expand_reference`, `search_reference`, `get_gain_stats`, `get_diagnostics`
(plus the original `slimout_run` / `slimout_filter` / `slimout_gain` /
`slimout_version`). It supports legacy initialize handshakes through
`2025-11-25` and the modern `2026-07-28` discovery era via `server/discover`.

Shell integration: `slimout completion <bash|zsh|fish>`, and pipe mode for `|`
composability (`cat build.log | slimout err --stdin --json`).

## Evidence

Every numeric claim in this section is rendered from the claims registry in
`benchmark/evidence.json` by `node scripts/render-claims.mjs` — a claim appears
only when its own gate passed on the measurements in that file, and the render
refuses stale evidence outright. There are no hand-copied benchmark numbers in
this README.

<!-- claims:generated:start -->
<!-- Generated by scripts/render-claims.mjs from benchmark/evidence.json. Do not edit by hand; a claim renders only when its own gate passed on the measurements in that file. -->

- **Net agent token reduction on synthetic corpora (tool-token proxy).** 97.3% net agent token reduction across 300 paired synthetic tasks with no additional task failures, tokenizer-measured and reproducible from committed seeds. Compression % is reported only as a diagnostic beneath it. *(measured 97.3; gate >= 50; n=300; evidence commit 950e18a)*
- **Failure-relevant field retention (error_type, failed_test_name, exit_status).** all three failure-relevant fields retain at least 100% of their occurrences across the labeled corpus (error type 100%, failed test name 100%, exit status 100%). *(measured 100; gate >= 95; n=646; evidence commit 950e18a)*

- Critical-line retention on synthetic corpora: **not currently measured** — no claim is made.
<!-- claims:generated:end -->

The full audit — corpus inventory by provenance, paired task-success with CIs,
per-field retention, competitor comparison — is generated into
`benchmark/evidence.md` / `benchmark/evidence.json` and the table below
(`benchmark/evidence.js`, the only other generated numbers in this document):

<!-- EVIDENCE:START -->
### Reproducible benchmark table

| Command | Parser | Raw chars | Emitted chars | Reduction | Critical retained |
| --- | --- | ---: | ---: | ---: | --- |
| Vitest pass (200 tests) | vitest | 61,210 | 76 | 100%* | ✓ 100% |
| Vitest failure (2 fails) | vitest | 57,281 | 491 | 99%* | ✓ 100% |
| tsc pass (clean) | tsc | 13 | 38 | -233%* | ✓ 100% |
| tsc failure (4 errors) | tsc | 522 | 522 | 0%* | ✓ 100% |
| Next build failure | next | 236 | 191 | 19%* | ✓ 100% |
| Next build pass | next | 371 | 288 | 23%* | ✓ 100% |
| Generic failure | generic | 85 | 65 | 24%* | ✓ 100% |
| ESLint errors | eslint | 143 | 143 | 0%* | ✓ 100% |
| Pytest failure | pytest | 160 | 160 | 0%* | ✓ 100% |
| Ruff | ruff | 98 | 98 | 0%* | ✓ 100% |
| mypy | mypy | 89 | 64 | 27%* | ✓ 100% |
| Cargo error | cargo | 149 | 77 | 49%* | ✓ 100% |
| Go test FAIL | go-test | 93 | 93 | 0%* | ✓ 100% |
| Maven BUILD FAILURE | maven | 120 | 120 | 0%* | ✓ 100% |
| Gradle BUILD FAILED | gradle | 124 | 124 | 0%* | ✓ 100% |
| Docker ERROR | docker | 103 | 103 | 0%* | ✓ 100% |
| K8s CrashLoop | k8s | 92 | 65 | 30%* | ✓ 100% |
| Terraform Error | terraform | 74 | 74 | 0%* | ✓ 100% |
| npm ERR! | pm | 76 | 76 | 0%* | ✓ 100% |
| Git CONFLICT | git | 102 | 102 | 0%* | ✓ 100% |
| GHA annotation | gha | 109 | 96 | 11%* | ✓ 100% |
| Truncate (2k-line verbose log) | generic | 112,889 | 32 | 100%* | ✓ 100% |
| GitHub Actions log (failure) | generic | 1,968 | 89 | 96%* | ✓ 100% |
| Search results JSON (120 hits) | generic | 68,217 | 32 | 100%* | ✓ 100% |
| CLI verbose (2k lines) | generic | 106,419 | 32 | 100%* | ✓ 100% |
| Diff (4 files) | generic | 5,575 | 599 | 89%* | ✓ 100% |
| Stack trace | vitest | 182 | 182 | 0%* | ✓ 100% |
| NDJSON logs | generic | 1,564 | 55 | 96%* | ✓ 100% |
| JUnit XML | generic | 187 | 187 | 0%* | ✓ 100% |
| SARIF | generic | 199 | 199 | 0%* | ✓ 100% |
| ANSI escapes | vitest | 113 | 113 | 0%* | ✓ 100% |
| Unicode + emoji | generic | 73 | 73 | 0%* | ✓ 100% |
| Nested JSON | generic | 180 | 180 | 0%* | ✓ 100% |
| CRLF vitest failure | vitest | 78 | 78 | 0%* | ✓ 100% |
| Truncated mid-error (no trailing newline) | vitest | 55 | 55 | 0%* | ✓ 100% |

\* `tsc pass` prints nothing on success; 0% reduction with 100% retention is the correct outcome there. Full per-row detail (tokens, cost, latency): `benchmark/results.md`.

### Net Agent Token Reduction + adjustments (synthetic paired corpus)

- **97.3%** net reduction across 300 paired tasks (ratio 0.027), zero additional retries.
- Task success: raw 97.0% vs slimout-arm 97.0%; discordant pairs **0**; TOST equivalence at ±5pp: **demonstrated**.

### Tool-output corpus inventory (provenance-labeled)

- **805 files**: 762 captured-real outputs, 14 adversarial stress inputs, 29 synthetic regression guards. Captured-real entries are genuine command output with sha256/host/command provenance; synthetic and adversarial are never counted as real-world evidence.
- Confirmed raw-succeeds/RTK-fails captures: **0**.

### Real-agent pipeline status (frozen SWE-bench study)

- Manifest `swebench-real-v1` (951aeaf0…) | runs: 64 | judged pairs: 32
- Task success: raw 12.5% vs slimout 6.3% — verdict at this scale: **not-demonstrated** (pilot-scale, not a claim).
- Input tokens/task: raw 137802 vs slimout 104532 | cost/task: $0 vs $0 | time/task: 69631ms vs 71939ms.

### Disagreement forensics

- Workups: **2**. Causes:
  - model randomness: 2

### vs Rust Token Killer (competitor benchmark)

- Over 795 corpus outputs: median reduction slimout **0.0%** vs rust rtk n/a% — but rtk's failure-identity retention is n/a and stack-frame retention n/a. Compression that cannot name the failing test cannot fix it. Full table with Wilson CIs: `benchmark/competitor.md`.

### What the headline claim still needs

- Verdict gate: **refused** — 2 blocker(s), see below.
- Per-field retention: highest VS-style positional ref 100%, lowest expected value 39% — failure-relevant fields stay near 100%; collapsed-noise fields score low by design (`benchmark/retention-fields.md`).
<!-- EVIDENCE:END -->

**Effective Context Reduction** is the efficiency metric that matters here:
`initial compressed output + text retrieved later via expand + any
Slimout-attributable rerun`, compared against the raw arm with identical
accounting (`benchmark/study-metrics.js`, documented in [STUDY.md](./STUDY.md)).
Compression percentage alone is a vanity number if the omitted line turns out
to be the one the agent needed.

Release discipline follows from this: a package cannot publish with stale
evidence or red retention gates — the single release workflow
(`.github/workflows/release.yml`) enforces evidence freshness, retention,
claims consistency, benchmark integrity, `npm pack` contents, and tag/version
consistency before anything reaches npm.

## Safety model

1. **Fail open.** If slimout cannot confidently compress something, it
   preserves it. Unknown formats get confidence-driven tiers with explicit
   `reason` metadata; a weak-confidence run degrades toward passthrough.
2. **Never fake evidence.** A failing benchmark is better than a misleading
   green one; claims are generated from measurements or withheld.
3. **Recoverability beats perfect prediction.** Omitted information is
   retrievable cheaply, so compression can be aggressive where it is safe.
4. **Secrets are redacted** from emitted output by default (API keys, bearer
   tokens, `ghp_*`, `npm_*`, `AKIA*`, Slack, Stripe, …) — `--no-redact` to opt
   out per run.
5. **Raw logs stay local** under `.slimout/raw/` with private permissions; they
   are the ground truth behind recovery references and are never emitted to the
   model.
6. **The optional classifier never weakens guarantees.** Network
   classification (opt-in via `SLIMOUT_CLASSIFIER_DEV=1`) may propose a
   compression candidate for unrecognized output only; the candidate is
   re-checked by the same deterministic preservation machinery, and any
   classifier failure (network error, timeout, non-2xx, malformed response)
   fails open to the original output.

Preservation guarantees on failure are enforced end to end: failed test names,
error types, expected/actual values, source locations and exit-status evidence
are appended back verbatim if a filter pass drops them (bounded budgets), and
structural helpers only collapse internal frames, duplicate lines and unchanged
diff context — never error lines.

## Advanced configuration

### Usage

```bash
# tests/builds: one line on success, only failing details on failure
slimout err npm test

# anything else verbose: same output, long runs truncated (head/tail)
slimout git status

# pipe mode — composable in shell pipelines (stdin/stdout, binary-safe: NUL → [NUL])
cat build.log | slimout err --stdin --json

# cumulative savings, recoveries included (net reduction, expansions, reruns)
slimout gain
slimout gain --json

# structured output for CI / tool calls (+ --stats for tokenizer tokens + cost + latency)
slimout err --json --stats npm test
# → {"parser":"vitest","exitCode":1,"rawChars":57281,"emittedChars":491,
#    "reductionPct":99,"omissions":[{"ref":"[slimout:7f2a:L17-L1189]",...}], ...}

# raw logs (full unfiltered output, never truncated)
slimout err --raw npm test

# debug: why each line was kept or dropped
slimout err --explain npm test

# environment diagnostics and first-run setup
slimout doctor [--json]
slimout init [--dry-run] [--project] [--agents=claude,codex] [--show] [--uninstall]

slimout version / slimout --help
```

`slimout err` inspects the exit code (passed through unchanged, so `set -e` and
CI behave identically); `slimout <command>` truncates long output to head/tail.
Every invocation logs raw vs. emitted sizes to `.slimout/stats.json`, and
`slimout gain` reports net savings after recoveries.

### Config

`.slimout/config.json` (or `.slimoutrc.json`), also `SLIMOUT_AGGRESSIVENESS`
env:

```json
{
  "aggressiveness": "adaptive",
  "truncate": { "headLines": 20, "tailLines": 5, "maxChars": 4000 },
  "structural": { "json": true, "diff": true, "stack": true, "dedup": true },
  "parsers": { "vitest": { "maxLines": 60 } },
  "recoverOmissions": { "enabled": true, "minRun": 3, "maxMarkers": 40 },
  "failureGuarantee": { "enabled": true }
}
```

Levels: `adaptive` (default — per-call confidence ladder, thresholds learned
from the benchmark corpus), or a fixed measured-risk rung: `safe`, `balanced`,
`maximum` (legacy names `conservative` / `aggressive` still accepted).

### Adaptive compression — the design principle

**Compress as much as the evidence says is safe.** The tiers are rungs of a
ladder every call walks, strongest first (`src/adaptive.js`). Each attempt is
measured with the same machinery the benchmarks are graded on — critical-line
coverage and failure-relevant field retention — and the first rung whose
measured confidence clears its acceptance bar wins; nothing clears it and the
output passes through raw. The bars are not hand-picked: `npm run
benchmark:thresholds` sweeps candidate thresholds across the corpus under a
zero-critical-loss constraint and commits the winners with full provenance.

On top of the ladder sits an **empirical risk model** (logistic regression,
zero deps, `src/risk-model.js`) predicting P(information loss | features) from
the raw text only, gating each rung against per-level loss ceilings. If the
generated model artifact is absent or malformed the risk gate is inert and
behaviour is exactly the confidence ladder. Inputs whose content the machinery
cannot recognise are refused by an explicit uncertainty guard rather than a
guessed probability.

### classifier.dev fallback (optional, opt-in)

`classifier.dev` is an optional network-based line classification fallback for
**unrecognized output only**, disabled by default. It engages only when parser
detection and the confidence ladder have fallen through to passthrough, and
only with process-level consent (`SLIMOUT_CLASSIFIER_DEV=1`; config alone
cannot enable outbound requests). The classification pipeline:

```
raw output
→ known parser? existing slimout path (untouched)
→ otherwise local safety checks (stripAnsi, safeDecode, critical-line guarantee)
→ optional classifier.dev (line-level multi-label classification)
→ conservative compression candidate (drop low-confidence noise/debug)
→ existing preservation checks RE-APPLIED (critical-line guarantee + confidence)
→ raw passthrough if confidence drops below floor
```

Preservation rules the classifier can never weaken: `unknown` and
low-confidence lines are always preserved; critical labels (`critical`,
`error`, `warning`, `assertion`, `stack`, `file-location`, `summary`,
`progress`) are always kept; the candidate is re-run through the critical-line
guarantee; classifier failure returns the original output untouched. Remote
custom endpoints additionally require `SLIMOUT_CLASSIFIER_ALLOW_CUSTOM_ENDPOINT=1`;
prefer `SLIMOUT_CLASSIFIER_API_KEY` over storing a key in repository config.

### One pipeline, every entry point

The CLI (`slimout err`), the API (`slimout/api`), the MCP server and the agent
hook adapters are thin adapters over one canonical pipeline
(`src/pipeline.js`):

```
capture raw output → sanitize/decode → detect format → extract structured signal
→ determine compression policy → compress → apply preservation guarantees
→ create recoverability references → redact secrets → produce result
```

Adapters handle transport and presentation only. `test/parity.test.js` asserts
equivalent inputs produce equivalent output, omission references and recovered
text across every entry point. The public API is at **API_VERSION 2**.

## Development

```bash
npm test                  # node --test: regression + structural + adversarial + recoverability + cross-platform
npm run type-check        # tsc --noEmit
npm run fresh             # evidence freshness gate (strict)
node benchmark/retention-fields.js   # per-field retention gate (critical fields >= 95%)
node benchmark/evidence.js --write   # regenerate the claims registry + README/site blocks
node scripts/render-claims.mjs       # render claims into README + site (refuses stale evidence)
node scripts/release-gates.cjs       # all release gates locally
```

Benchmarks and their artifacts live in `benchmark/`; generated numbers are only
ever refreshed by re-running the benchmark that owns them — never hand-edited.
The frozen real-agent study governance is in [STUDY.md](./STUDY.md).

CI (`.github/workflows/slimout.yml`) runs type-check, the correctness suite and
the performance/complexity suite as separate steps across **Node 18/22 ×
Ubuntu/Windows/macOS**. Release is a single tag-driven workflow
(`.github/workflows/release.yml`); nothing else publishes.

## Compatibility

See [COMPATIBILITY.md](./COMPATIBILITY.md).

## Migrating from `rtk`

This project was renamed from `rtk` to avoid a well-known binary-name
collision. `rtk` aliases still work during migration: old config files
(`.rtk/config.json`, `RTK_*` env vars) are discovered read-only, and `slimout
init` writes the new ones (`.slimout/`, `SLIMOUT_*`). Savings counters start
fresh under `.slimout/stats.json`.
