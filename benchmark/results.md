# SLIMOUT benchmark — evidence

Generated: 2026-10-03T20:45:57.531Z
Commit: 950e18a
Tokenizer: chars/4 (js-tiktoken o200k_base when available, else chars/4 fallback)

| Command | Parser | Raw chars | Emitted chars | Reduction | Raw tokens | Emitted tokens | Token red. | Saved $/1k runs* | Latency | Critical retained |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Vitest pass (200 tests) | vitest | 61210 | 76 | 100% | 15303 | 19 | 100% | $38.21 | 0.9ms | ✓ 100% |
| Vitest failure (2 fails) | vitest | 57281 | 491 | 99% | 14320 | 123 | 99% | $35.49 | 1.6ms | ✓ 100% |
| tsc pass (clean) | tsc | 13 | 38 | -192% | 3 | 10 | -233% | $0.00 | 0.2ms | n/a |
| tsc failure (4 errors) | tsc | 522 | 522 | 0% | 131 | 131 | 0% | $0.00 | 0.5ms | ✓ 100% |
| Next build failure | next | 236 | 191 | 19% | 59 | 48 | 19% | $0.028 | 0.4ms | ✓ 100% |
| Next build pass | next | 371 | 288 | 22% | 93 | 72 | 23% | $0.053 | 0.1ms | ✓ 100% |
| Generic failure | generic | 85 | 65 | 24% | 21 | 16 | 24% | $0.013 | 4.2ms | ✓ 100% |
| ESLint errors | eslint | 143 | 143 | 0% | 36 | 36 | 0% | $0.00 | 0.5ms | ✓ 100% |
| Pytest failure | pytest | 160 | 160 | 0% | 40 | 40 | 0% | $0.00 | 0.3ms | ✓ 100% |
| Ruff | ruff | 98 | 98 | 0% | 25 | 25 | 0% | $0.00 | 0.3ms | ✓ 100% |
| mypy | mypy | 89 | 64 | 28% | 22 | 16 | 27% | $0.015 | 0.3ms | ✓ 100% |
| Cargo error | cargo | 149 | 77 | 48% | 37 | 19 | 49% | $0.045 | 0.3ms | ✓ 100% |
| Go test FAIL | go-test | 93 | 93 | 0% | 23 | 23 | 0% | $0.00 | 0.3ms | ✓ 100% |
| Maven BUILD FAILURE | maven | 120 | 120 | 0% | 30 | 30 | 0% | $0.00 | 0.2ms | ✓ 100% |
| Gradle BUILD FAILED | gradle | 124 | 124 | 0% | 31 | 31 | 0% | $0.00 | 0.2ms | ✓ 100% |
| Docker ERROR | docker | 103 | 103 | 0% | 26 | 26 | 0% | $0.00 | 0.2ms | ✓ 100% |
| K8s CrashLoop | k8s | 92 | 65 | 29% | 23 | 16 | 30% | $0.018 | 0.3ms | ✓ 100% |
| Terraform Error | terraform | 74 | 74 | 0% | 19 | 19 | 0% | $0.00 | 0.2ms | ✓ 100% |
| npm ERR! | pm | 76 | 76 | 0% | 19 | 19 | 0% | $0.00 | 0.2ms | ✓ 100% |
| Git CONFLICT | git | 102 | 102 | 0% | 26 | 26 | 0% | $0.00 | 0.3ms | ✓ 100% |
| GHA annotation | gha | 109 | 96 | 12% | 27 | 24 | 11% | $0.0075 | 0.4ms | ✓ 100% |
| Truncate (2k-line verbose log) | generic | 112889 | 32 | 100% | 28222 | 8 | 100% | $70.53 | 0.7ms | n/a |
| GitHub Actions log (failure) | generic | 1968 | 89 | 95% | 492 | 22 | 96% | $1.18 | 0.3ms | ✓ 100% |
| Search results JSON (120 hits) | generic | 68217 | 32 | 100% | 17054 | 8 | 100% | $42.62 | 0.5ms | n/a |
| CLI verbose (2k lines) | generic | 106419 | 32 | 100% | 26605 | 8 | 100% | $66.49 | 0.4ms | n/a |
| Diff (4 files) | generic | 5575 | 599 | 89% | 1394 | 150 | 89% | $3.11 | 0.1ms | ✓ 100% |
| Stack trace | vitest | 182 | 182 | 0% | 46 | 46 | 0% | $0.00 | 0.2ms | ✓ 100% |
| NDJSON logs | generic | 1564 | 55 | 96% | 391 | 14 | 96% | $0.943 | 0.0ms | ✓ 100% |
| JUnit XML | generic | 187 | 187 | 0% | 47 | 47 | 0% | $0.00 | 0.0ms | ✓ 100% |
| SARIF | generic | 199 | 199 | 0% | 50 | 50 | 0% | $0.00 | 0.0ms | ✓ 100% |
| ANSI escapes | vitest | 113 | 113 | 0% | 28 | 28 | 0% | $0.00 | 0.0ms | ✓ 100% |
| Unicode + emoji | generic | 73 | 73 | 0% | 18 | 18 | 0% | $0.00 | 0.0ms | ✓ 100% |
| Nested JSON | generic | 180 | 180 | 0% | 45 | 45 | 0% | $0.00 | 0.1ms | ✓ 100% |
| CRLF vitest failure | vitest | 78 | 78 | 0% | 20 | 20 | 0% | $0.00 | 0.0ms | ✓ 100% |
| Truncated mid-error (no trailing newline) | vitest | 55 | 55 | 0% | 14 | 14 | 0% | $0.00 | 0.0ms | ✓ 100% |

> Tokenizer: chars/4. When js-tiktoken is installed, token counts use o200k_base (GPT-4o family); else chars/4 fallback. Both are reported where applicable.
> Fixtures are deterministic synthetic logs shaped like real tool output (see `benchmark/fixtures.js`, `datasets.js`).
> Reduction = `1 − emitted/raw`. Critical retained checks that every failure/error/total line the developer needs is still present.
> `*` Saved $/1k runs = tokensSaved × $2.50/1M (GPT-4o input price) × 1000 — blended table in `src/tokens.js` has Claude/Gemini too.
> Latency = parser filter time per fixture (p50 proxy; wall-clock in `performance.now()`).<br> `tsc pass` raw is near-empty (tsc prints nothing on success); slimout collapses it to one line — the negative % reflects that the shell wrapper dominates.
> Representative datasets: GitHub Actions, JSON/search results, CLI verbose, diff, stack, NDJSON, JUnit, SARIF, ANSI, Unicode — plus all 15+ tool parsers.
> Latency: p50/p95 measured in benchmark/perf.js (separate harness).
