# SLIMOUT — raw vs SLIMOUT agent-solve benchmark

Generated: 2026-10-03T15:12:09.534Z
Tokenizer: chars/4

> Precondition for agent solves: every fix-critical needle present in raw output is still present in SLIMOUT-compressed output, at lower token cost. Tokenizer: chars/4.
> No LLM calls — this harness measures needle retention + context saving; swap `hasNeedles()` for a model call to make it a live agent benchmark (same cases + needles are the ground truth).

| Case | Parser | Raw tokens | SLIMOUT tokens | Saved | $ saved/1k runs* | Fixable? |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| Vitest — wrong discount math (assertion diff + stack) | vitest | 14,320 | 123 | 99% (~14,197) | $35.49 | ✓ yes — all needles retained |
| tsc — 4 type errors (file:line + TS code) | tsc | 131 | 131 | 0% (~0) | $0.00 | ✓ yes — all needles retained |
| Next build — type error in page (Failed to compile + file ref) | next | 59 | 48 | 19% (~11) | $0.028 | ✓ yes — all needles retained |
| Generic tool failure (Error + totals) | generic | 21 | 16 | 24% (~5) | $0.013 | ✓ yes — all needles retained |
| tsc — single TS error with context line (true TS shape) | tsc | 37 | 37 | 0% (~0) | $0.00 | ✓ yes — all needles retained |

> Fixable = every fixNeedle present in SLIMOUT output. Tokenizer: chars/4. Cost/1k runs = tokensSaved × $2.50/1M (GPT-4o input) — see src/tokens.js for Claude/Gemini table.
> CI fails if any SLIMOUT row is not fixable.
