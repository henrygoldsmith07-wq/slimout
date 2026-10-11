# slimout — context intelligence for AI coding agents

**slimout** decides what information an AI coding agent actually needs to
receive — and keeps everything else recoverable.

It filters noisy command output down to what an agent needs (one line on
success, only failure-critical detail on failure), understands what the agent has
**already seen**, and attaches a reference to anything it removed so the agent
can get it back. Per-tool parsers, structural compression
(JSON/diff/stack/JUnit/SARIF), adaptive aggressiveness learned from benchmark
evidence, and preservation guarantees.

Two things distinguish it from a plain output compressor:

- **Reversible.** Anything removed is stored content-addressed and reachable via
  a `§slimout:ref:<id>§` handle (`slimout expand`). Compression is a bet that the
  agent will not need something; a bet is only honest if it can be called.
- **Context-aware.** The same command run twice produces a delta report instead
  of the same wall of text: *"previously seen 400 lines; 2 new, 2 removed."*

```bash
npx slimout init          # detect agents, configure, done
slimout profile           # what this project actually runs
slimout context           # what was removed and kept recoverable
slimout expand §slimout:ref:1ebf4754cfdb1f5f§   # get the original back
```

## Context intelligence

Slimout records what it removed and what the agent has already been shown. That
turns compression from a one-way decision into a reviewable one.

| Capability | Command | What it answers |
| --- | --- | --- |
| Recoverable references | `slimout context`, `slimout expand <ref>`, `slimout inspect <ref>` | What did you remove, and can I get it back? |
| Novelty / deduplication | reported as `novelty` on each call | Have I already seen this? What changed? |
| Explainable importance | `slimout importance` | Which lines matter most, and why? |
| Project profile | `slimout profile` | What does this project actually run? |
| Context policies | `config.policies` | Never compress this; never persist that |

The same surface is available over MCP (`slimout_context`, `slimout_expand`,
`slimout_search`, `slimout_importance`, `slimout_profile`), so an agent can
recover dropped information without a human in the loop.

**Recovery is opt-in and never a dependency.** Nothing is written unless
`.slimout/` exists, secrets are redacted *before* anything reaches disk, blobs
are integrity-checked on read, and every failure path degrades to the behaviour
slimout had before the feature existed. See
[`src/context/README.md`](src/context/README.md) for the invariants.

## Renamed from rtk — migration

The name `rtk` collides with at least two other installed binaries (see rtk-ai/rtk's own collision warnings). This project is now **slimout**. What changes:

| Before | After |
| --- | --- |
| `npm i -g rtk` | `npm i -g slimout` |
| `rtk err npm test` | `slimout err npm test` |
| `.rtk/config.json`, `.rtkrc.json`, `.rtk/` | `.slimout/config.json`, `.slimoutrc.json`, `.slimout/` |
| `RTK_AGGRESSIVENESS`, `RTK_CONTEXT_WINDOW`, `RTK_PRESET` env vars | `SLIMOUT_*` (old names still read as deprecated aliases) |

Old config files are still discovered read-only, so an existing setup keeps working until you run `slimout init` to write the new one. Savings counters start fresh under `.slimout/stats.json`.

## Invisible integrations — agents don't need to remember slimout

The successful version of this tool never requires the agent to type a special
prefix. slimout installs itself into the agent loop, so an ordinary `npm test`
becomes: **agent → slimout → npm test → compressed result → agent**, with exit
codes passed through untouched.

```bash
npx slimout init        # that's it: detect agents, one prompt, done
```

```
Detected:
✓ Claude Code
✓ OpenCode
✗ Cursor (not found)

Install integration? [Y/n] y

Done. Commands are now compressed automatically.
```

Flags for explicit control:

```bash
slimout init --agents=claude,opencode,cursor,codex   # specific agents only
slimout init --project                               # scope to this repo instead of global
slimout init --show / --uninstall / --legacy         # inspect · remove · old CLAUDE.md flow
```

| Agent | Mechanism | Installed to |
| --- | --- | --- |
| Claude Code | PreToolUse hook rewrites Bash/PowerShell commands (`permissionDecision: allow` + `updatedInput`, per the hooks reference) and adds one context line noting the output was compressed | `.claude/settings.json` or `~/.claude/settings.json` |
| OpenCode | Plugin mutates `args.command` in `tool.execute.before` (thin delegator to the binary) | `.opencode/plugins/slimout.js` |
| Cursor | MCP registration exposing `slimout_run` / `slimout_filter` | `.cursor/mcp.json` or `~/.cursor/mcp.json` |
| Codex | MCP server under `[mcp_servers.slimout]` | `~/.codex/config.toml`, or project `.codex/config.toml` with `--project` |
| Any MCP client | stdio server: `node bin/slimout.js mcp` | your client's config |

Slimout's stdio MCP server supports the legacy initialize-handshake revisions through `2025-11-25` and the modern `2026-07-28` discovery era via `server/discover`. Modern clients can discover capabilities and call tools without a session handshake.

The MCP `slimout_run` tool accepts either a quoted `command` string or an
exact `argv` array; use `argv` when arguments contain complex quoting or
spaces. Cursor and Codex registrations launch the `mcp` subcommand directly.

Rewrite policy is conservative by design: known-noisy commands only (tests,
builds, linters, package installs, log-like listings); never compound
pipelines, redirects, `sudo`, interactive programs, or slimout itself. A
command must actually *invoke* a known-noisy tool: triggers are anchored to the
start of the command, so a tool merely mentioned in a quoted argument or a file
name (`echo "run npm test"`, `git commit -m "fix tsc errors"`, `cat
tsc-report.txt`) is left alone. Launcher prefixes are still honoured, so
`npx tsc`, `python -m pytest` and `bunx vitest` are wrapped. The
hook handler fail-opens on any surprise — a missed compression is cheap, a
broken session is not. Existing settings are backed up (`*.bak-slimout`) on
first modification, other hooks/MCP servers are preserved, and everything is
idempotent across repeated installs.

Plain `slimout init` now detects supported coding agents and installs the
appropriate integration after one confirmation. Use `slimout init --legacy`
only when you explicitly want the older `./CLAUDE.md` instruction-block flow.
`slimout init --show` is read-only: it reports whether each selected
integration is healthy, stale, or not installed without rewriting config.

## Adaptive compression — the design principle

**Compress as much as the evidence says is safe.** `conservative` / `balanced` /
`aggressive` are not three settings you must pick between; they are rungs of a
ladder every call walks, strongest first (`src/adaptive.js`). Each attempt is
measured with the same machinery the benchmarks are graded on — critical-line
coverage and failure-relevant field retention — and the first rung whose
measured confidence clears its acceptance bar wins:

```
parser confidence 0.95, known output format, fields intact  → aggressive
confidence 0.85, partially recognised                       → balanced
confidence 0.50, unknown structure                          → conservative
nothing retained enough signal                              → passthrough (raw)
```

The bars are not hand-picked: `npm run benchmark:thresholds` sweeps candidate
thresholds across the paired corpus + fixture set under a **zero-critical-loss
constraint**, maximizes characters saved among feasible candidates, and commits
the winners to `src/thresholds.json` with full provenance. Runtime validates
that artifact and falls back to documented defaults if it is missing or
malformed. The payload's `compression.adaptive` block records which thresholds
were used and how the ladder walked, so every adaptive decision is auditable.

### Empirical risk policy

Confidence alone says what survived; it cannot say whether the *next* output's
shape is historically lossy. On top of the ladder sits an **empirical risk
model**: logistic regression (hand-rolled, zero deps) trained on real evidence
to predict P(information loss | features). Features are extracted from the raw
text only (`src/features.js`) — parser confidence prior, tool family,
critical-field count, size/line counts, stack depth, error counts,
unrecognized-line fraction, warning density, exit-code and structural buckets —
and the model gates each accepted rung against per-level loss ceilings:

```
predicted risk < 0.1%   → aggressive allowed
predicted risk < 0.5%   → balanced allowed
predicted risk < 2%     → conservative allowed
above that              → minimal / passthrough only
```

The model is retrained from the corpus by `node benchmark/train-risk-model.mjs`
(`--write` is implicit), which commits `src/lib/generated/riskModel.json`. If
that artifact is absent or malformed, the risk gate is inert and behavior is
exactly the confidence ladder described above. Ceilings can be overridden in
`src/thresholds.json` under `"riskBands"`.

**Honesty about the training data** (from the trainer's own report): the
dataset was 1,337 rows (805 corpus logs × {aggressive, balanced}, unmeasurable
rows excluded) with **27 positives** — needle-loss events relative to the same
pipeline at conservative, plus SWE failure-corpus entries as positives.
Holdout AUC was 1.00 on this corpus, but positives are thin and tsc-heavy, so
per-family calibration is thin too; bands are recalibrated by rerunning the
trainer, and inputs whose content the machinery cannot recognize (>50%
unrecognized lines — no measurable loss history exists for them) are refused by
an explicit uncertainty guard rather than by a guessed probability.

## Evidence

Everything numeric in this section is **generated** by
`node benchmark/evidence.js --write` from the live benchmark runs and spliced
in below — no hand-copied numbers. Full audit with CIs and provenance:
`benchmark/evidence.md` / `evidence.json`; machine-readable dashboard feed:
`benchmark/dashboard.json`.

<!-- EVIDENCE:START -->
### Reproducible benchmark table

| Command | Parser | Raw chars | Emitted chars | Reduction | Critical retained |
| --- | --- | ---: | ---: | ---: | --- |
| Vitest pass (200 tests) | vitest | 61,210 | 76 | 100%* | ✓ 100% |
| Vitest failure (2 fails) | vitest | 57,281 | 491 | 99%* | ✓ 100% |
| tsc pass (clean) | tsc | 13 | 38 | -83%* | ✓ 100% |
| tsc failure (4 errors) | tsc | 522 | 522 | 0%* | ✓ 100% |
| Next build failure | next | 236 | 191 | 25%* | ✓ 100% |
| Next build pass | next | 371 | 288 | 27%* | ✓ 100% |
| Generic failure | generic | 85 | 65 | 30%* | ✓ 100% |
| ESLint errors | eslint | 143 | 143 | 0%* | ✓ 100% |
| Pytest failure | pytest | 160 | 160 | 0%* | ✓ 100% |
| Ruff | ruff | 98 | 98 | 0%* | ✓ 100% |
| mypy | mypy | 89 | 64 | 29%* | ✓ 100% |
| Cargo error | cargo | 149 | 77 | 51%* | ✓ 100% |
| Go test FAIL | go-test | 93 | 93 | 0%* | ✓ 100% |
| Maven BUILD FAILURE | maven | 120 | 120 | 0%* | ✓ 100% |
| Gradle BUILD FAILED | gradle | 124 | 124 | 0%* | ✓ 100% |
| Docker ERROR | docker | 103 | 103 | 0%* | ✓ 100% |
| K8s CrashLoop | k8s | 92 | 65 | 23%* | ✓ 100% |
| Terraform Error | terraform | 74 | 74 | 0%* | ✓ 100% |
| npm ERR! | pm | 76 | 76 | 0%* | ✓ 100% |
| Git CONFLICT | git | 102 | 102 | 0%* | ✓ 100% |
| GHA annotation | gha | 109 | 96 | 13%* | ✓ 100% |
| Truncate (2k-line verbose log) | generic | 112,889 | 2,232 | 98%* | ✓ 100% |
| GitHub Actions log (failure) | generic | 1,968 | 89 | 96%* | ✓ 100% |
| Search results JSON (120 hits) | generic | 68,217 | 1,067 | 98%* | ✓ 100% |
| CLI verbose (2k lines) | generic | 106,419 | 2,373 | 98%* | ✓ 100% |
| Diff (4 files) | generic | 5,575 | 599 | 84%* | ✓ 100% |
| Stack trace | vitest | 182 | 182 | 0%* | ✓ 100% |
| NDJSON logs | generic | 1,564 | 55 | 97%* | ✓ 100% |
| JUnit XML | generic | 187 | 187 | 0%* | ✓ 100% |
| SARIF | generic | 199 | 199 | 0%* | ✓ 100% |
| ANSI escapes | vitest | 113 | 113 | 0%* | ✓ 100% |
| Unicode + emoji | generic | 73 | 73 | 0%* | ✓ 100% |
| Nested JSON | generic | 180 | 180 | 0%* | ✓ 100% |
| CRLF vitest failure | vitest | 78 | 78 | 0%* | ✓ 100% |
| Truncated mid-error (no trailing newline) | vitest | 55 | 55 | 0%* | ✓ 100% |

\* `tsc pass` prints nothing on success; 0% reduction with 100% retention is the correct outcome there. Full per-row detail (tokens, cost, latency): `benchmark/results.md`.

### Net Agent Token Reduction + adjustments (synthetic paired corpus)

- **97.5%** net reduction across 300 paired tasks (ratio 0.025), zero additional retries.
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
- Per-field retention: highest failed test name 100%, lowest actionable remediation clues 3% — failure-relevant fields stay near 100%; collapsed-noise fields score low by design (`benchmark/retention-fields.md`).
<!-- EVIDENCE:END -->



Reproduce:

```bash
npm run benchmark            # 34-case evidence table with tokenizer tokens + cost + latency
npm run benchmark:write      # also writes benchmark/results.md + results.json
node benchmark/agent-solve.js   # raw vs SLIMOUT fixability (no LLM calls, tokenizer-accurate)
node benchmark/agent-live.js    # live LLM task-success raw vs SLIMOUT (skips gracefully when no keys)
node benchmark/paired.js --count=300   # large paired raw-vs-SLIMOUT benchmark (250–500+ tasks, TOST + McNemar)
node benchmark/levels.js               # conservative vs balanced vs aggressive compression comparison
node benchmark/retention-fields.js     # per-field information-retention accuracy (filename/line/error type/…)
node benchmark/failure-corpus.js       # raw-succeeds-SLIMOUT-fails capture + cause classification
node benchmark/retention.js     # retention on real corpus/ + synthetic tsc
node benchmark/perf.js          # latency p50/p95 + memory + very-large output
node benchmark/agent-live.js --tier=frontier --corpus 20   # live with a capability tier
node benchmark/evidence.js --write         # the full evidence audit (see benchmark/evidence.md)
```

## Before / After

**Vitest — 200 passing tests (raw bloats context):**

```
# raw: 1,200 lines, 61k chars — every ✓ case + summary
 ✓ src/lib/foo0.test.ts > suite 0 > case 0 (2ms)
 ✓ src/lib/foo1.test.ts > suite 1 > case 1 (2ms)
 ... (1,197 more lines)
 Test Files  10 passed (10)
      Tests  200 passed (200)
   Duration  3.21s
```

```
# slimout err npm test — 3 lines, 76 chars
 Test Files  10 passed (10)
      Tests  200 passed (200)
   Duration  3.21s
```

**Vitest — 2 failures (raw buries the fix in 1,173 lines of passing noise):**

```
# slimout err npm test — 15 lines, 491 chars — every FAIL, assertion, stack, total retained
FAIL src/lib/billing.test.ts > createInvoice > case 0
AssertionError: expected 9000 to equal 8000
Expected: 8000
Received: 9000
 ❯ src/lib/billing.ts:142:19
   at src/lib/billing.test.ts:40:12
 ... (totals + duration)
```

**JSON search results — 120 hits (schema-aware compression):**

```
# raw: 45k chars — full pretty JSON with empty facets, nulls, verbose snippets
# slimout err --stdin (structural json): 4k chars — nulls/empties pruned, long arrays capped, long strings truncated, errors preserved
```

**Diff — 4 files (unchanged hunks collapsed):**

```
# raw: 1,800 chars — 20 unchanged context lines per hunk
# slimout err --stdin: 600 chars — ... 14 unchanged lines omitted ... around each change
```

## Net Agent Token Reduction — the primary metric

Compression percentage is a property of a *string*. What an agent operator pays
for is the whole *run* — and the two can move in opposite directions. A filter
that deletes 95% of a command's output but hides the line the model needed does
not save money: the agent re-runs the command unfiltered, asks for the raw log,
and burns extra reasoning turns. The run gets more expensive while the filter
reports record compression.

So the headline number SLIMOUT reports — in `benchmark/paired.md`,
`benchmark/evidence.md` and the external-eval summary — is measured over
entire agent runs, both arms, identical tasks:

```
Net Agent Token Reduction = 1 − (Σ agent input tokens with SLIMOUT)
                                / (Σ agent input tokens without SLIMOUT)
```

Every token entering model context counts: system prompt, history, every tool
result across every turn. Output compression is still printed, but as a
diagnostic — never as the headline (`src/net-savings.js` enforces this).

The ratio is then stress-tested along four independent dimensions, each asking
whether the savings survive a specific failure mode:

| Adjustment | Question it answers |
| --- | --- |
| **Retry-adjusted** | Do savings survive extra round trips? Each SLIMOUT-caused retry costs a full raw-arm round trip re-read plus completion. |
| **Cost-adjusted** | Do they survive dollar pricing? Measured provider usage when available; input **and** output tokens priced otherwise — output growth from confused agents erodes savings that input metrics can't see. |
| **Latency-adjusted** | Do they survive end-to-end wall clock? Reduction is scaled by raw/SLIMOUT time per task, so slower runs shrink credited savings. |
| **Success-adjusted** | Do they survive task success? Tokens "saved" on tasks SLIMOUT failed are excluded — only pairs both arms solved count. |

A tool can look excellent on compression and negative on net; reporting all five
numbers side by side is what makes that visible instead of hideable.

## What the evidence does *not* yet show

The generated block above is produced from the committed artifacts; this section
is static methodology — it explains what the numbers cannot say.

**"No significant difference" is not equivalence.** A benchmark that reports
raw and slimout scoring identically is a comparison of two counts. Upgrading it
to a significance test and reading p > 0.05 as equivalence would be the classic
error: a non-significant result is also what a small sample produces when the
arms *do* differ. Equivalence has to be tested directly, against a margin fixed
in advance (TOST, `src/equivalence.js`), which is what the paired harness does.
With perfect scores the interval still bounds at ±60 points on tiny samples;
about **248 paired cases** are needed for a ±5-point margin at 80% power — that
figure derives from the fixed statistical parameters in `src/equivalence.js`,
not from any measurement, which is why the real study targets 1,024 preregistered tasks.

Two further things current benchmarks cannot see:

- **Retries.** A filter that removes the line an agent needed does not fail
  silently; the agent re-runs the command unfiltered and pays for another turn.
  `src/verdict.js` counts that and `src/net-savings.js` folds it into the
  retry-adjusted figure above, because an 86%
  reduction that causes retries on one call in eight is a net token **loss**
  while still reporting 86%.
- **Fixtures measure fixtures.** The synthetic cases were written by the same
  person as the parsers, so the parsers meet exactly the shapes they were built
  for. Real output has interleaved stderr, carriage-return progress bars, stacks
  from transitive dependencies and buffers truncated mid-token. That gap is why
  the captured-real corpus (see the provenance inventory above) and the frozen
  SWE-bench study exist as separate evidence tiers.

`benchmark/evidence.md` (generated by `node benchmark/evidence.js --write`) is
the full audit: corpus inventory by provenance, paired task-success with CIs,
per-field retention, failure-corpus status, real-agent pipeline status, and the
explicit split between **claims currently supported** and **claims not yet
supported**.

`headlineVerdict()` emits the claim only when the reduction is in the claimed
band, retries did not increase, equivalence is demonstrated, and the corpus is
real. Today it refuses, and prints why. That refusal is checked into
`benchmark/evidence.md` next to the good numbers rather than left to be
inferred.

## Preservation guarantees

On failure (`exitCode != 0`), slimout **never drops**:

- `FAIL` / `Error` / `AssertionError` / `Type error` / `Failed to compile` headers
- File references (`src/foo.ts:line:col`, `./src/app/page.tsx:42:10`)
- Stack frames (`at ...:line:col`, `❯`)
- Totals and duration (`Tests 1 failed`, `Found N errors`, `Duration`)

Structural helpers (dedup, stack, diff, JSON) are conservative: they only collapse internal frames, duplicate lines, and unchanged diff context — never error lines. CI asserts 100% needle retention across synthetic fixtures **and** the regression suite (`test/regression.test.js`, adversarial and fuzz cases).

### classifier.dev fallback (optional, opt-in)

`classifier.dev` is an **optional** network-based line classification fallback for **unrecognized output only**. It is disabled by default and must be explicitly opted in — Slimout never makes a classifier network call unless `SLIMOUT_CLASSIFIER_DEV=1` is set.

**When it engages:**
- The existing parser detection + confidence ladder has already fallen through to `passthrough` on the `generic` parser (i.e., the output shape was not recognized)
- `SLIMOUT_CLASSIFIER_DEV=1` provides process-level consent for network classification; config alone cannot enable outbound requests

**The classification pipeline:**
```
raw output
→ known parser? existing Slimout path (untouched)
→ otherwise local safety checks (stripAnsi, safeDecode, critical-line guarantee)
→ optional classifier.dev (line-level multi-label classification)
→ conservative compression candidate (drop low-confidence noise/debug)
→ existing preservation checks RE-APPLIED (critical-line guarantee + computeConfidence)
→ raw passthrough if confidence drops below floor
```

**Multi-label taxonomy:** `critical`, `error`, `warning`, `assertion`, `stack`, `file-location`, `summary`, `progress`, `debug`, `noise`, `unknown`

**Preservation rules (classifier.dev never weakens guarantees):**
- `unknown` is **always** preserved — any line whose classification confidence is lowest
- Low-confidence content (confidence < 0.45) is **always** preserved
- Critical labels (`critical`, `error`, `warning`, `assertion`, `stack`, `file-location`, `summary`, `progress`) are **always** kept
- The candidate is re-run through slimout's **existing** critical-line guarantee (`applyCriticalGuarantee`) — top-scoring failure lines the filter dropped are appended back
- The result is re-scored with `computeConfidence` and must clear the passthrough floor
- **Critical-line rules override classifier output** — even if the classifier calls a `FAIL`/`Error`/stack line `noise`, the critical-line guarantee restores it
- Classifier failure (network error, timeout, non-2xx, malformed response) returns the original passthrough output untouched

```json
// .slimout/config.json
{
  "classifierDev": {
    "enabled": true,
    "endpoint": "https://classifier.dev/v1/classify",
    "apiKey": "sk-...",
    "timeoutMs": 2000
  }
}
```

If the endpoint is a remote host other than the official `classifier.dev`
endpoint, Slimout also requires `SLIMOUT_CLASSIFIER_ALLOW_CUSTOM_ENDPOINT=1`.
Loopback endpoints are allowed for local testing. Prefer
`SLIMOUT_CLASSIFIER_API_KEY` (or `CLASSIFIER_API_KEY`) over storing a key in
repository config.


Slimout uses classifier.dev's v1 batch contract: `{ inputs, labels, instructions, multi, max_labels }`. It accepts both single-label `{ label, confidence }` and multi-label `{ labels, confidence }` results; unscored/null-confidence results are treated as `unknown` and preserved. See `src/classifier.js` for the validation contract.

## Usage

```bash
# tests/builds: one line on success, only failing details on failure
slimout err npm test
slimout err npm run build

# anything else verbose: same output, long runs truncated (head/tail)
slimout git status
slimout find . -name "*.js"

# pipe mode — composable in shell pipelines (stdin/stdout, binary-safe: NUL → [NUL])
cat build.log | slimout err --stdin --json
cat results.json | slimout err --stdin --explain
echo "$output" | slimout --stdin

# cumulative savings
slimout gain
slimout gain --json

# per-tool parsers (auto-selected from argv + output sniffing; 20+ tool families)
#   vitest/jest/eslint, tsc, next, pytest/ruff/mypy, cargo, go test, gradle/maven, docker, k8s, terraform, pm (npm/yarn/pnpm), git, GHA → specific parser, else → generic
slimout err npx tsc --noEmit
slimout err npm run build   # next build when next is in the command

# adaptive compression (default): strength chosen per call from measured evidence
#   aggressive  ← confidence ≥ accept.aggressive   (known format, fields intact)
#   balanced    ← confidence ≥ accept.balanced     (partially recognised)
#   conservative← confidence ≥ accept.conservative (unknown structure)
#   passthrough ← nothing cleared its bar          (possible information loss)
slimout err npm test
slimout err --auto npm test            # same ladder, explicit alias
# force a FIXED level instead (disables adaptivity):
slimout err --level=conservative npm test
slimout err --aggressive npm test
# also: .slimout/config.json { "aggressiveness": "adaptive" } or env SLIMOUT_AGGRESSIVENESS

# structured output for CI / tool calls (+ --stats for tokenizer tokens + cost + latency)
slimout err --json --stats npm test
# → {"parser":"vitest","exitCode":1,"rawChars":57281,"emittedChars":491,"reductionPct":99,"rawLines":1173,"emittedLines":15,"tokensSaved":14197,"output":"…","redacted":false,"rawLog":null}

# raw logs (full unfiltered output, never truncated)
slimout err --raw npm test
# → writes .slimout/raw/<timestamp>__<cmd>.log + prints filtered output

# debug: why each line was kept or dropped (+ --stats)
slimout err --explain npm test
slimout err --explain --json --stats npm test   # structured explain: { explain: [{i, kept, reason, line}] }

# secret redaction (on by default; covers api_key, bearer, ghp_*, npm_*, AKIA*, slack, stripe, …)
slimout err npm test              # redacts
slimout err --no-redact npm test  # disable for this run

# delta-only: on a repeat run, show only what changed (opt-in, safe)
# Run the same command twice. The second run prints only the new lines plus a
# header naming the reference that still holds the full output, so nothing is
# lost and the agent never mistakes the delta for the command's output.
slimout err npm test              # first run
slimout err --delta npm test      # second run: "… — 2 new, 1 removed of 400 lines" + only the new lines
cat log | slimout err --stdin --delta   # same in pipe mode
# Novel output is never affected: --delta only fires when an earlier run of the
# same command (or stdin:parser:exit identity) is already in .slimout
slimout err --stdin --delta       # --delta is off if there is no previous run
```
slimout completion bash   # also: zsh, fish
# add to ~/.bashrc: eval "$(slimout completion bash)"

# install invisible integrations for detected coding agents
slimout init
slimout init --show          # read-only integration health/status
slimout init --project       # install into this repo instead of globally
slimout init --legacy        # old CLAUDE.md/.slimout instruction flow

slimout version / slimout --version / slimout --help
```

`slimout err` inspects the exit code; `slimout <command>` truncates long stdout/stderr to head/tail (configurable via `.slimout/config.json` `truncate`). Every invocation logs raw vs. emitted sizes to `.slimout/stats.json` (tokenizer-accurate when js-tiktoken installed) (nearest ancestor `.slimout/` or cwd); `slimout gain` reports totals, efficiency bar, tokens saved (~chars/4), and per-command breakdown.

Raw logs live in `.slimout/raw/` and are never emitted to the agent — they’re the ground truth for debugging. Exit codes are always passed through unchanged so `set -e` and CI behave identically.

## AI access (opt-in)

The compression pipeline itself never calls a model — it is deterministic and fails open. `slimout ai` is an **explicit, opt-in** command that calls a live model through the provider registry in `src/providers.js` (OpenRouter free tier, NVIDIA NIM, OpenAI, Anthropic, Gemini). It is exposed on the CLI, the API (`slimout/api`) and the MCP server (`slimout_ask`).

```bash
slimout ai "explain this failing test"        # default tier: small (cheapest)
slimout ai --tier=frontier "explain this failing test"
slimout ai --model=openai/gpt-4o-mini "summarise this diff"
slimout ai --list                              # show what is configured
echo "summarise" | slimout ai --stdin          # pipe a prompt
cat prompt.txt | slimout ai --json --stdin     # structured result
```

**Safety boundary.** `slimout ai` degrades cleanly and never crashes the agent loop:
- With no provider credentials configured, it resolves to a `skipped` result and prints a message telling you exactly which env var to set (`NVAPI_API_KEY`, `OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `GEMINI_API_KEY`). Exit code stays `0`.
- A model call that fails after retries returns a `skipped` result with the reason — it does not throw into the caller.
- Provider SDKs (OpenAI/Anthropic/Gemini) are loaded lazily and only if installed; without them the relevant lane degrades to `skipped` rather than crashing.

**Model selection.** `SLIMOUT_AI_MODEL=<id>` picks a specific model; otherwise the cheapest model in the requested `--tier` is chosen. The free OpenRouter/Frontier models require only `OPENROUTER_API_KEY` (no paid account).

`slimout ai` is intentionally **not** on the `slimout err` hot path: compression remains fast, deterministic, and credential-free. Use it when you want a second opinion on a fixture you already captured.

## Config

`.slimout/config.json` (or `.slimoutrc.json` in the repo root), also `SLIMOUT_AGGRESSIVENESS` env:

```json
{
  "aggressiveness": "adaptive",
  "truncate": { "headLines": 20, "tailLines": 5, "maxChars": 4000 },
  "structural": { "json": true, "diff": true, "stack": true, "dedup": true },
  "parsers": { "vitest": { "maxLines": 60 } }
}
```

Levels: `adaptive` (default — per-call confidence ladder, thresholds learned from
the benchmark corpus), or a fixed measured-risk rung: `safe`, `balanced`, or
`maximum`. The legacy names `conservative` and `aggressive` remain accepted
as aliases for `safe` and `maximum`.

Executable JavaScript plugins are disabled by default, including paths listed in
repository config. Set `SLIMOUT_ALLOW_PLUGINS=1` only for a project whose plugin
code you trust; `slimout doctor` reports whether configured plugins are enabled.

## Install

```bash
# from a clone of this repository
npm ci
npm test
npm link              # exposes `slimout` on PATH (dev)
npm pack && npm i -g slimout-*.tgz   # local tarball install
# when published:
npm i -g slimout
# or one-off:
npx slimout err npm test
```

Requires Node ≥ 18. One dependency (`js-tiktoken`, loaded lazily for tokenizer-accurate counts — falls back to chars/4 if unavailable). Cross-platform (Windows/macOS/Linux); wrapped commands use bounded `spawnSync` execution and binary-safe NUL handling. Optional network classification is isolated to the async adaptive CLI path and remains disabled unless explicitly opted in.

## Compatibility

See [COMPATIBILITY.md](./COMPATIBILITY.md).

CI (`.github/workflows/slimout.yml`) runs `verify` on Ubuntu, plus a **Node 18/22 × Ubuntu/macOS/Windows** matrix for the full suite — the cross-platform tests assert Windows/macOS behaviour, so running them only on Linux would not verify what they claim.

A separate `evidence-freshness` job gates the release. Generated benchmark artifacts record the commit they were produced from, and freshness is judged by whether the **runtime code** changed since then:

```bash
node scripts/evidence-freshness.js          # exits 1 if release-critical evidence is stale
node scripts/evidence-freshness.js --strict # also fail on non-critical staleness
node scripts/evidence-freshness.js --json   # machine-readable
```

Because the check is about runtime code rather than a bare SHA comparison, it is satisfiable: commit code → the gate goes red → re-run the benchmark (`node benchmark/evidence.js --write`) → commit the evidence → green. Stale numbers are fixed by re-running the benchmark that owns them; generated results are never hand-edited.

## One pipeline, four entry points

The CLI (`slimout err`), the programmatic API (`slimout/api`), the MCP server and the agent hook adapters are all thin adapters over one canonical pipeline:

```
resolve policy → sanitize input → detect parser → compress →
preservation guarantees → redaction → result
```

- `src/policy.js` is the only place that decides *how hard* to compress, and the only definition of tier names (`safe`/`balanced`/`maximum` and the legacy spellings).
- `src/pipeline.js` owns the sequence, including the critical-line guarantee, the raw-output fallback and redaction — so an embedded caller gets the same protection as the CLI.
- Config precedence is identical everywhere: **invocation → env → project config → global config → documented default** (`adaptive`).

`test/parity.test.js` asserts that equivalent inputs produce equivalent output across the API, the CLI and MCP.

Note: the public API is at **API_VERSION 2** — v1 forced `level: 'balanced'` when a caller omitted it, which made the API compress differently from the CLI on the same project.

## Development

```bash
npm test                  # node --test (regression + structural + tokenizer + fuzz + adversarial + pathological + cross-platform)
npm run benchmark         # 34-case evidence table with tokens + cost + latency; asserts 100% retention
node benchmark/paired.js --help      # large paired raw-vs-SLIMOUT harness (TOST/McNemar built in)
node benchmark/agent-live.js --help  # live LLM task-success (needs OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY)
```

## Integrations

- **Claude Code**: `slimout init` writes to `CLAUDE.md`; `slimout err` is the preferred wrapper for test/build tool calls.
- **Codex / Freebuff / other agents**: same `CLAUDE.md` hint; `slimout gain --json` and `slimout err --json --stats` are machine-readable.
- **Shell**: `slimout completion <bash|zsh|fish>` for completion; stdin/stdout pipe mode for `|` composability.
