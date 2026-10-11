# SLIMOUT live agent benchmark — raw vs SLIMOUT task success

Generated: 2026-10-10T13:23:16.821Z
SLIMOUT commit: f0eae6ce0aee484512c971149dc1232b2e8a5808
Corpus version: corpus-1146-187e4f96
Tokenizer: o200k_base
Providers: all
Tier: all
Live keys present: no (precondition only)

> No live API keys detected (OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY). Results below are precondition needle-retention checks (same as `benchmark/agent-solve.js`), not live model calls. Add keys and re-run to get true task-success numbers.

| Case | Kind | Model/Provider | Tier | Success | Latency | Needles |
| --- | --- | --- | --- | --- | --- | --- |
| Vitest — wrong discount math (assertion diff + stack) | raw | precondition | — | ✓ | — | ✓ |
| Vitest — wrong discount math (assertion diff + stack) | slimout | precondition | — | ✓ | — | ✓ |
| tsc — 4 type errors (file:line + TS code) | raw | precondition | — | ✓ | — | ✓ |
| tsc — 4 type errors (file:line + TS code) | slimout | precondition | — | ✓ | — | ✓ |
| Next build — type error in page (Failed to compile + file ref) | raw | precondition | — | ✓ | — | ✓ |
| Next build — type error in page (Failed to compile + file ref) | slimout | precondition | — | ✓ | — | ✓ |
| Generic tool failure (Error + totals) | raw | precondition | — | ✓ | — | ✓ |
| Generic tool failure (Error + totals) | slimout | precondition | — | ✓ | — | ✓ |
| tsc — single TS error with context line (true TS shape) | raw | precondition | — | ✓ | — | ✓ |
| tsc — single TS error with context line (true TS shape) | slimout | precondition | — | ✓ | — | ✓ |

> Summary: raw 5/5 fixable, SLIMOUT 5/5 fixable. SLIMOUT must not lose success vs raw.

> Tier analysis: run with --tier=frontier vs --tier=small to compare compression safety by model capability. Small models are more sensitive to context removal — their discordant rate is the early warning.
