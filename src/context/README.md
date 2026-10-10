# Context Intelligence

This directory is the part of Slimout that knows what an agent has **already
seen** and what it can **get back**. The rest of `src/` decides how to represent
one buffer; this layer supplies the two inputs that decision was missing:
history and recoverability.

It is deliberately a *layer over* the canonical pipeline, not a second pipeline.
Nothing here compresses. If you find yourself writing a parser or a summariser in
this directory, it belongs in `src/parsers/` or `src/structural.js` instead.

## Modules

| File | Owns | Does not own |
| --- | --- | --- |
| `store.js` | Content-addressed, recoverable storage of dropped text | Deciding what to drop |
| `history.js` | Novelty/difference measurement between two outputs | Storing anything |
| `policy.js` | Declarative per-artifact rules (`never_persist`, `preserve`, …) | Parsing or compressing |
| `importance.js` | Explainable ranking of what matters in a buffer | Probabilities or calibration |
| `capabilities.js` | Model context windows and prices | Tokenization (`src/tokens.js`) |
| `profile.js` | Read-only summary of a project's real traffic | Changing behaviour |
| `index.js` | The surface the pipeline calls | — |

## The two questions

**1. What can no longer be seen?** → `createRecoveryReference`

When `compress()` removes bytes, the removed text is stored and a
`§slimout:ref:<id>§` handle is attached to the result. `slimout expand`
resolves it. The id is `SHA-256(content)`, so the same bytes always produce the
same reference across runs and machines.

**2. What has already been seen?** → `dedupeAgainstHistory`

Compares the current output against the last run of the same command using an
O(n) multiset line diff, and reports the delta. The full text is still emitted;
the delta is evidence, not a replacement.

## Invariants (each one is load-bearing)

1. **Recovery is never a reliability dependency.**
   Every operation returns `null` on failure and every call site is wrapped. A
   full disk, a read-only directory or a corrupt blob degrades to exactly the
   behaviour Slimout had before this layer existed. A recovery feature that can
   break the agent's workflow has inverted its own risk.

2. **Storage is opt-in.**
   Nothing is written unless `.slimout/` already exists (created by
   `slimout init`). The compression path never creates it. This keeps the hot
   path side-effect-free for projects that have not opted in, and stops the
   store from writing into directories — test corpora, read-only trees — that
   are expected to stay untouched. `SLIMOUT_RECOVERY=0` disables it outright.

3. **Redaction happens before persistence.**
   The store holds the *redacted* text. `src/raw.js` deliberately keeps
   unredacted bytes because a human opts into that diagnostic; a reference is
   read by a *model*, so writing pre-redaction text would create a credential
   file the moment any command printed one. An expanded reference therefore can
   never return a secret that redaction removed.

4. **Integrity is checked on read.**
   `get()` re-hashes the blob and refuses to return it if it does not match its
   address. Recovery that silently returns the wrong bytes is worse than
   recovery being unavailable.

5. **Project isolation.**
   Storage is keyed by a hash of the resolved project root. A reference from one
   project resolves to that project's content or to nothing.

6. **Bounded.**
   A byte budget with least-recently-written eviction (default 64 MB). An
   unbounded recovery store is a disk leak that looks like a feature until the
   machine fills up.

7. **Deterministic.**
   No counters, no randomness, no timestamps in identity. Only `createdAt`
   metadata is time-based, and it is not part of any id.

## Honesty rules

These are product decisions, not stylistic ones:

- **Importance is a band, not a probability.** `importance.js` returns
  `high`/`medium`/`low`/`noise` plus the named signals that fired. It has not
  been calibrated against outcomes, so a numeric score would be a fabricated
  confidence. The band is a claim the evidence supports: *this ranks above
  that*.
- **Importance is validated, not assumed.** `benchmark/importance.js` measures
  the ranking against the needle labels in `benchmark/run.js` — labels written
  for the retention gates and independent of this model. It gates on *actionable*
  recall (needles a developer would act on) and reports strict recall separately,
  because `Duration` must survive compression but ranking timing metadata above
  diagnostics would be a worse product. The gate found six real signal bugs on
  first run, including `npm ERR!` banded as noise and `BUILD FAILURE` missed by a
  word boundary.
- **Unknown models are not guessed.** `capabilities.js` returns an explicit
  `unknown` record with `null` window and `null` price. Silently pricing an
  unrecognised model as a generic one is how a cost report becomes fiction.
- **Absent data is reported as absent.** The profile reports safety counters as
  `null` until at least one run has recorded outcomes. Reporting `0` would read
  as "nothing unsafe was ever prevented", which the data cannot support.
- **Pricing is a dated snapshot.** Every estimate carries
  `PRICING_SNAPSHOT`, so a stale number is visible rather than trusted.

## Safety outcomes

`stats.record` accepts an optional `outcomes` object and maintains a
project-level `safety` roll-up: fail-open count (split by safety vs budget),
redactions, how many removals were made recoverable, and how many policy rules
matched. `slimout profile` renders it.

Counters are only written when the caller actually knows the answer. A
passthrough (`contentRemoved: false`) is counted in neither the recoverable nor
the not-recoverable bucket, so the ratio stays meaningful.

## Policy actions

`policy.js` sits *above* the engine and delegates to mechanisms that already
exist, so the worst a bad policy can do is choose a setting a user could have
typed:

| Action | Effect | Delegates to |
| --- | --- | --- |
| `never_compress` | Emit raw text, skip structural passes and truncation | The fail-open raw path |
| `preserve` | Raise the effective rung | `config.applyLevelPolicy` |
| `aggressive` | Lower the effective rung | `config.applyLevelPolicy` |
| `never_persist` | Force `recoverable: false` | The store's opt-out |
| `always_redact` | Force redaction on | `src/redact.js` |

Patterns are literal substrings unless they contain `*`. This is deliberate:
user config must not be able to hand the hot path a catastrophic-backtracking
regex.

Precedence when several rules match: `never_compress` > `never_persist` >
`preserve` > `always_redact` > `aggressive` > `adaptive`. A protective rule
always beats a convenience rule.

## Configuration

```json
{
  "dedupAcrossCommands": false,
  "policies": [
    { "match": "*.env",       "action": "never_persist" },
    { "match": "migration",   "action": "never_compress", "reason": "schema changes need full review" },
    { "match": "git status",  "action": "aggressive" }
  ]
}
```

## Surfaces

CLI: `context`, `expand`, `inspect`, `importance`, `profile`.
MCP: `slimout_context`, `slimout_expand`, `slimout_search`, `slimout_importance`,
`slimout_profile`.

## Performance notes

- `compress()` touches this layer only when bytes were actually removed, so an
  uncompressible command pays one integer comparison.
- Novelty uses a hash-multiset diff, not LCS: O(n) rather than O(n·m). A
  10,000-line log against a 10,000-line previous log is 10,000 operations, not
  100 million.
- `context/capabilities.js` and `context/importance.js` are pure and allocation
  light; both are safe on the hot path.
- Store reads are `readFileSync` on a single small file; the index is the
  metadata files themselves, so there is no separate index to keep in sync or
  to corrupt.
