# SLIMOUT retention — per-field accuracy

Generated: 2026-08-25T06:17:30.711Z
SLIMOUT commit: 860730d14ba6c1128ad788eead1b1da7daaf8e51
Corpus version: corpus-52-f25f6ab5
Tokenizer: o200k_base

> Cases evaluated: 61 (synthetic + adversarial + captured). Captured logs are ground truth for real-world retention; synthetic shows parser robustness.

## Per-field retention (all cases, where field appears in raw)

| Field | Cases with field | Total instances | Retained | Retention | Cases perfect |
| --- | ---: | ---: | ---: | ---: | ---: |
| filename | 49 | 198 | 66 | 33% | 73% |
| path | 34 | 81 | 47 | 58% | 82% |
| line number | 37 | 329 | 107 | 33% | 76% |
| column | 33 | 323 | 102 | 32% | 73% |
| VS-style positional ref | 1 | 1 | 1 | 100% | 100% |
| error type | 47 | 62 | 61 | 98% | 98% |
| failed test name | 10 | 22 | 22 | 100% | 100% |
| expected value | 9 | 13 | 10 | 77% | 78% |
| actual value | 5 | 6 | 4 | 67% | 60% |
| relevant stack frame | 23 | 288 | 77 | 27% | 78% |
| exit status | 13 | 16 | 15 | 94% | 92% |
| command | 9 | 16 | 10 | 63% | 56% |
| warning type | 6 | 11 | 9 | 82% | 67% |
| root-cause context | 6 | 11 | 5 | 45% | 67% |
| actionable remediation clues | 7 | 9 | 7 | 78% | 71% |

> Critical fields (error type, failed test, exit status) must be ≥95% retained. Filename/line/stack include passing-noise and internal frames that are intentionally collapsed, so their overall pct is lower by design — per-parser tables show the failure-relevant retention.

## Per-parser family retention (retention % where applicable)

| Parser | filename | path | line_number | column | positional_ref | error_type | failed_test_name | expected_value | actual_value | stack_frame | exit_status | command | warning_type | root_cause | remediation |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cargo | 100% | 100% | 100% | 100% | — | 100% | — | — | — | — | — | — | 50% | 0% | 0% |
| eslint | 100% | 100% | 100% | 100% | — | 100% | — | — | — | — | — | 100% | 100% | — | 100% |
| generic | 20% | 61% | 83% | 83% | — | 100% | — | 33% | 50% | 85% | 80% | 64% | 100% | 100% | 100% |
| gha | 75% | — | 67% | 67% | — | 100% | — | — | — | 67% | 100% | 50% | — | — | — |
| go-test | 100% | — | 100% | — | — | 100% | 100% | — | — | — | — | — | — | — | — |
| gradle | 100% | 100% | 100% | 100% | — | 100% | 100% | — | — | — | 100% | — | — | 100% | 100% |
| k8s | — | — | — | — | — | 100% | — | — | — | — | — | — | 100% | — | — |
| maven | 100% | 100% | — | — | — | 100% | — | — | — | — | 100% | — | — | — | — |
| next | 100% | 100% | 100% | 100% | — | 100% | — | — | — | 100% | — | — | — | 100% | — |
| pytest | 100% | 100% | 100% | — | — | 100% | 100% | 100% | 100% | — | — | — | — | — | — |
| ruff | 100% | — | 1% | 1% | — | 0% | — | — | — | 1% | — | — | — | — | — |
| terraform | 100% | — | — | — | — | 100% | — | — | — | — | — | — | — | — | — |
| tsc | 63% | 50% | 77% | 77% | 100% | 100% | — | — | — | 0% | — | — | — | — | — |
| vitest | 34% | 33% | 65% | 67% | — | 100% | 100% | 89% | 67% | 100% | 100% | — | — | — | — |

## Failing cases (any field <100% where critical)

> 16 case(s) lost a critical field:

| File | Parser | Field | Missing |
| --- | --- | --- | --- |
| vitest-fail.log | vitest | filename | src/lib/foo0.test.ts, src/lib/foo1.test.ts |
| vitest-pass.log | generic | filename | src/lib/foo0.test.ts, src/lib/foo1.test.ts |
| diff-4files.log | generic | filename | a/src/file0.ts, b/src/file0.ts |
| stack.log | generic | filename | node_modules/vitest/dist/run.js |
| stack.log | generic | line_number | :95:5 |
| playwright-fail.log | generic | line_number | :18:5 |
| gha-real-fail.log | gha | filename | home/runner/work/_actions/actions/setup-node/v4/dist/setup/index.js |
| gha-real-fail.log | gha | line_number | :4:5 |
| gha-real-fail.log | gha | stack_frame | at cleanup (/home/runner/work/_actions/actions/setup-node/v4/dist/setup/index.js:4:5 |
| git-conflict.log | generic | filename | src/app.ts |
| massive-stack.log | ruff | line_number | :10:5, :11:5 |
| massive-stack.log | ruff | error_type | Error: |
| massive-stack.log | ruff | stack_frame | at func0 (src/app.ts:10:5, at func1 (src/app.ts:11:5 |
| interleaved-parallel.log | generic | line_number | :71:5, :73:5 |
| interleaved-parallel.log | generic | stack_frame | at src/worker1.ts:71:5, at src/worker0.ts:73:5 |
| windows-paths.log | tsc | filename | Users\runner\project\src\app.ts, project\src\bar.ts |
| windows-paths.log | tsc | line_number | :42:10, :100:20 |
| windows-paths.log | tsc | stack_frame | at C:\project\src\bar.ts:100:20 |
| unix-paths.log | tsc | filename | src/app/page.tsx |
| unix-paths.log | tsc | line_number | :42:10 |
| unix-paths.log | tsc | stack_frame | at ./src/app/page.tsx:42:10 |
| real-git-status.log | generic | filename | github/workflows/rtk.yml, apps/revise/e2e/answer-corpus.spec.ts |
| real-git-diff.log | generic | filename | github/workflows/rtk.yml, apps/revise/e2e/answer-corpus.spec.ts |
| real-node-test-fail.log | vitest | filename | Node.js |
| real-node-test-fail.log | vitest | line_number | :152, :219:10 |
| synthetic/vitest | vitest | filename | src/lib/foo0.test.ts, src/lib/foo1.test.ts |
| synthetic/stack | generic | filename | node_modules/vitest/dist/run.js |
| synthetic/stack | generic | line_number | :95:5 |

## Provenance

```
slimout commit: 860730d14ba6c1128ad788eead1b1da7daaf8e51
benchmark: 0.4.0
corpus: corpus-52-f25f6ab5
os: Windows_NT 10.0.26200 x64
date: 2026-08-25T06:17:30.711Z
```
