# SLIMOUT retention — per-field accuracy

Generated: 2026-10-03T14:44:02.125Z
SLIMOUT commit: dbde8707283a568af88dd52ac01bf9a26f5d94d8
Corpus version: corpus-1146-4b00ddbc
Tokenizer: chars/4

> Cases evaluated: 815 (synthetic + adversarial + captured). Captured logs are ground truth for real-world retention; synthetic shows parser robustness.

## Per-field retention (all cases, where field appears in raw)

| Field | Cases with field | Total instances | Retained | Retention | Cases perfect |
| --- | ---: | ---: | ---: | ---: | ---: |
| filename | 678 | 2894 | 2764 | 96% | 97% |
| path | 111 | 1172 | 1159 | 99% | 96% |
| line number | 179 | 2682 | 2271 | 85% | 96% |
| column | 165 | 2259 | 1973 | 87% | 97% |
| VS-style positional ref | 541 | 1835 | 1835 | 100% | 100% |
| error type | 646 | 1044 | 1044 | 100% | 100% |
| failed test name | 16 | 114 | 114 | 100% | 100% |
| expected value | 23 | 59 | 23 | 39% | 83% |
| actual value | 13 | 54 | 54 | 100% | 100% |
| relevant stack frame | 54 | 1397 | 1249 | 89% | 96% |
| exit status | 21 | 24 | 24 | 100% | 100% |
| command | 110 | 163 | 161 | 99% | 98% |
| warning type | 59 | 502 | 402 | 80% | 93% |
| root-cause context | 21 | 42 | 42 | 100% | 100% |
| actionable remediation clues | 97 | 16685 | 16685 | 100% | 100% |

> Critical fields (error type, failed test, exit status) must be ≥95% retained. Filename/line/stack include passing-noise and internal frames that are intentionally collapsed, so their overall pct is lower by design — per-parser tables show the failure-relevant retention.

## Per-parser family retention (retention % where applicable)

| Parser | filename | path | line_number | column | positional_ref | error_type | failed_test_name | expected_value | actual_value | stack_frame | exit_status | command | warning_type | root_cause | remediation |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cargo | 100% | 100% | 100% | 100% | — | 100% | — | — | — | — | — | — | 100% | 100% | 100% |
| eslint | 100% | 100% | 100% | 100% | — | 100% | — | — | — | — | — | 100% | 100% | — | 100% |
| generic | 94% | 98% | 84% | 100% | — | 100% | 100% | 100% | 100% | 100% | 100% | 98% | 99% | 100% | 100% |
| gha | 100% | — | 100% | 100% | — | 100% | — | — | — | 100% | 100% | 100% | — | — | — |
| go-test | 100% | — | 100% | — | — | 100% | 100% | — | — | — | — | — | — | — | — |
| gradle | 100% | 100% | 100% | 100% | — | 100% | 100% | — | — | — | 100% | 100% | 100% | 100% | 100% |
| k8s | — | — | — | — | — | 100% | — | — | — | — | — | — | 100% | — | — |
| maven | 100% | 100% | — | — | — | 100% | — | — | — | — | 100% | — | — | — | — |
| next | 100% | 100% | 100% | 100% | — | 100% | — | — | — | 100% | — | — | — | 100% | — |
| pm | 76% | 100% | 77% | 77% | — | 100% | — | 100% | 100% | 100% | — | 100% | 100% | — | 100% |
| pytest | 86% | 100% | 100% | — | — | 100% | 100% | 100% | 100% | — | — | 100% | 66% | — | 100% |
| ruff | 100% | 100% | 40% | 38% | — | 100% | — | — | — | 37% | — | — | 100% | — | 100% |
| terraform | 100% | — | — | — | — | 100% | — | — | — | — | — | — | — | — | — |
| tsc | 100% | 100% | 100% | 100% | 100% | 100% | — | — | — | 100% | — | 100% | — | 100% | 100% |
| vitest | 97% | 100% | 94% | 94% | — | 100% | 100% | 32% | 100% | 100% | 100% | 100% | 100% | 100% | 100% |

## Failing cases (any field <100% where critical)

> 20 case(s) lost a critical field:

| File | Parser | Field | Missing |
| --- | --- | --- | --- |
| vitest-pass.log | generic | filename | src/lib/foo0.test.ts, src/lib/foo1.test.ts |
| ansi.log | vitest | filename | 33msrc/app.ts |
| ansi.log | vitest | stack_frame | at [33msrc/app.ts:10:5 |
| massive-stack.log | ruff | line_number | :60:5, :61:5 |
| massive-stack.log | ruff | stack_frame | at func50 (src/app.ts:60:5, at func51 (src/app.ts:61:5 |
| real-git-status.log | generic | filename | apps/revise/src/domain/learner-outcomes.ts, apps/revise/src/domain/learning-loop.test.ts |
| real-git-diff.log | generic | filename | github/workflows/rtk.yml, apps/revise/e2e/answer-corpus.spec.ts |
| mocha-express-test-err.log | pm | filename | Users\henry\AppData\Local\Temp\opencode\rtk-standalone\.corpus-cache\repos\express\node_modules\path-to-regexp\dist\index.js, Users\henry\AppData\Local\Temp\opencode\rtk-standalone\.corpus-cache\repos\express\node_modules\raw-body\index.js |
| mocha-express-test-err.log | pm | line_number | :85:11, :117:3 |
| mocha-express-test.log | vitest | filename | Users\henry\AppData\Local\Temp\opencode\rtk-standalone\.corpus-cache\repos\express\node_modules\router\lib\route.js, Users\henry\AppData\Local\Temp\opencode\rtk-standalone\.corpus-cache\repos\express\node_modules\path-to-regexp\dist\index.js |
| mocha-express-test.log | vitest | line_number | :89:21, :63:14 |
| mocha-express-test-rerun-err.log | pm | filename | Users\henry\AppData\Local\Temp\opencode\rtk-standalone\.corpus-cache\repos\express\node_modules\path-to-regexp\dist\index.js, Users\henry\AppData\Local\Temp\opencode\rtk-standalone\.corpus-cache\repos\express\node_modules\raw-body\index.js |
| mocha-express-test-rerun-err.log | pm | line_number | :85:11, :117:3 |
| mocha-express-test-rerun.log | vitest | filename | Users\henry\AppData\Local\Temp\opencode\rtk-standalone\.corpus-cache\repos\express\node_modules\router\lib\route.js, Users\henry\AppData\Local\Temp\opencode\rtk-standalone\.corpus-cache\repos\express\node_modules\path-to-regexp\dist\index.js |
| mocha-express-test-rerun.log | vitest | line_number | :89:21, :63:14 |
| npm-build-koa-build-out.log | generic | filename | dist/koa.mjs |
| npm-build-hono-build-out.log | generic | filename | build/build.ts, package.cjs.json |
| eslint-yargs-lint-out.log | generic | filename | Users\henry\AppData\Local\Temp\opencode\rtk-standalone\.corpus-cache\repos\yargs\test\parse-command.mjs, build/lib/parse-command.js |
| eslint-yargs-lint-err.log | generic | line_number | :23648 |
| eslint-yargs-lint.log | generic | filename | Users\henry\AppData\Local\Temp\opencode\rtk-standalone\.corpus-cache\repos\yargs\test\parse-command.mjs, build/lib/parse-command.js |
| npm-build-kleur-build-out.log | generic | filename | index.mjs, index.js |
| npm-install-debug-install-err.log | pytest | filename | Users\henry\AppData\Local\Temp\opencode\rtk-standalone\.corpus-cache\repos\debug\node_modules\call-bind-apply-helpers\applyBind.js, Users\henry\AppData\Local\Temp\opencode\rtk-standalone\.corpus-cache\repos\debug\node_modules\utils-merge\index.js |
| npm-install-debug-install.log | pytest | filename | Users\henry\AppData\Local\Temp\opencode\rtk-standalone\.corpus-cache\repos\debug\node_modules\call-bind-apply-helpers\applyBind.js, Users\henry\AppData\Local\Temp\opencode\rtk-standalone\.corpus-cache\repos\debug\node_modules\utils-merge\index.js |
| eslint-qs-lint-out.log | generic | line_number | :48, :63 |
| npm-test-picocolors-test-out.log | generic | filename | tests/test.js |
| npm-test-picocolors-test-rerun-out.log | generic | filename | tests/test.js |

## Provenance

```
slimout commit: dbde8707283a568af88dd52ac01bf9a26f5d94d8
benchmark: 0.4.0
corpus: corpus-1146-4b00ddbc
os: Windows_NT 10.0.19045 x64
date: 2026-10-03T14:44:02.125Z
```
