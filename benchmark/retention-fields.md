# SLIMOUT retention — per-field accuracy

Generated: 2026-10-10T13:20:13.335Z
SLIMOUT commit: f0eae6ce0aee484512c971149dc1232b2e8a5808
Corpus version: corpus-1146-187e4f96
Tokenizer: o200k_base

> Cases evaluated: 815 (synthetic + adversarial + captured). Captured logs are ground truth for real-world retention; synthetic shows parser robustness.

## Per-field retention (all cases, where field appears in raw)

| Field | Cases with field | Total instances | Retained | Retention | Cases perfect |
| --- | ---: | ---: | ---: | ---: | ---: |
| filename | 678 | 2894 | 1068 | 37% | 81% |
| path | 111 | 1172 | 222 | 19% | 52% |
| line number | 179 | 2682 | 320 | 12% | 20% |
| column | 165 | 2259 | 204 | 9% | 16% |
| VS-style positional ref | 541 | 1835 | 1477 | 80% | 88% |
| error type | 646 | 1044 | 992 | 95% | 95% |
| failed test name | 16 | 114 | 114 | 100% | 100% |
| expected value | 23 | 59 | 16 | 27% | 57% |
| actual value | 13 | 54 | 4 | 7% | 23% |
| relevant stack frame | 54 | 1397 | 165 | 12% | 52% |
| exit status | 21 | 24 | 24 | 100% | 100% |
| command | 110 | 163 | 81 | 50% | 55% |
| warning type | 59 | 502 | 163 | 32% | 42% |
| root-cause context | 21 | 42 | 11 | 26% | 48% |
| actionable remediation clues | 97 | 16685 | 430 | 3% | 45% |

> Critical fields (error type, failed test, exit status) must be ≥95% retained. Filename/line/stack include passing-noise and internal frames that are intentionally collapsed, so their overall pct is lower by design — per-parser tables show the failure-relevant retention.

## Per-parser family retention (retention % where applicable)

| Parser | filename | path | line_number | column | positional_ref | error_type | failed_test_name | expected_value | actual_value | stack_frame | exit_status | command | warning_type | root_cause | remediation |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cargo | 100% | 100% | 100% | 100% | — | 100% | — | — | — | — | — | — | 50% | 0% | 0% |
| diff | 100% | — | — | — | — | — | — | — | — | — | — | — | — | — | — |
| eslint | 100% | 100% | 100% | 100% | — | 100% | — | — | — | — | — | 100% | 100% | — | 100% |
| generic | 22% | 17% | 27% | 25% | — | 73% | 100% | 33% | 50% | 66% | 100% | 56% | 85% | 89% | 9% |
| gha | 75% | — | 67% | 67% | — | 100% | — | — | — | 67% | 100% | 50% | — | — | — |
| go-test | 100% | — | 100% | — | — | 100% | 100% | — | — | — | — | — | — | — | — |
| gradle | 13% | 50% | 11% | 11% | — | 100% | 100% | — | — | — | 100% | 0% | 0% | 50% | 50% |
| k8s | — | — | — | — | — | 100% | — | — | — | — | — | — | 100% | — | — |
| maven | 100% | 100% | — | — | — | 100% | — | — | — | — | 100% | — | — | — | — |
| next | 100% | 100% | 100% | 100% | — | 100% | — | — | — | 100% | — | — | — | 100% | — |
| pm | 0% | 0% | 3% | 3% | — | 50% | — | 0% | 0% | 6% | — | 0% | 0% | — | 0% |
| pytest | 1% | 100% | 100% | — | — | 14% | 100% | 100% | 100% | — | — | 0% | 0% | — | 1% |
| ruff | 76% | 100% | 2% | 2% | — | 40% | — | — | — | 2% | — | — | 0% | — | 0% |
| search | 100% | 100% | 100% | 100% | — | 100% | — | — | — | — | — | 100% | 100% | — | 100% |
| status | 100% | — | — | — | — | 100% | — | — | — | — | — | 100% | — | — | — |
| terraform | 100% | — | — | — | — | 100% | — | — | — | — | — | — | — | — | — |
| tsc | 87% | 65% | 11% | 11% | 80% | 98% | — | — | — | 0% | — | 80% | — | 0% | 46% |
| vitest | 10% | 9% | 5% | 5% | — | 90% | 100% | 26% | 4% | 6% | 100% | 0% | 0% | 0% | 9% |

## Failing cases (any field <100% where critical)

> 218 case(s) lost a critical field:

| File | Parser | Field | Missing |
| --- | --- | --- | --- |
| vitest-fail.log | vitest | filename | src/lib/foo0.test.ts, src/lib/foo1.test.ts |
| vitest-pass.log | generic | filename | src/lib/foo0.test.ts, src/lib/foo1.test.ts |
| stack.log | generic | filename | node_modules/vitest/dist/run.js |
| stack.log | generic | line_number | :95:5 |
| sarif.json | generic | filename | src/app.ts |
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
| real-node-test-fail.log | vitest | filename | Node.js |
| real-node-test-fail.log | vitest | line_number | :152, :219:10 |
| npm-build-ms-build-err.log | gradle | filename | Users/henry/AppData/Local/Temp/opencode/rtk-standalone/.corpus-cache/repos/ms/node_modules/rolldown-plugin-dts/dist/index.js, Users/henry/AppData/Local/Temp/opencode/rtk-standalone/.corpus-cache/repos/ms/node_modules/rolldown/dist/shared/bindingify-input-options-COG1sboO.mjs |
| npm-build-ms-build-err.log | gradle | line_number | :781:24, :1569:30 |
| npm-build-ms-build.log | gradle | filename | Users\henry\AppData\Local\Temp\opencode\rtk-standalone\.corpus-cache\repos\ms\tsdown.config.ts, src\index.ts |
| npm-build-ms-build.log | gradle | line_number | :781:24, :1569:30 |
| npm-install-express-install-err.log | generic | filename | registry.npmjs.org/ipaddr.js, ipaddr.js |
| npm-install-express-install.log | generic | filename | registry.npmjs.org/ipaddr.js, ipaddr.js |
| mocha-express-test-out.log | vitest | filename | express.json, Users\henry\AppData\Local\Temp\opencode\rtk-standalone\.corpus-cache\repos\express\node_modules\supertest\lib\test.js |
| mocha-express-test-out.log | vitest | line_number | :504:21, :308:13 |
| mocha-express-test-out.log | vitest | stack_frame | at Context.<anonymous> (test\res.download.js:40:10, at Context.<anonymous> (test\res.download.js:54:10 |
| mocha-express-test-err.log | pm | filename | Users\henry\AppData\Local\Temp\opencode\rtk-standalone\.corpus-cache\repos\express\test\app.param.js, Users\henry\AppData\Local\Temp\opencode\rtk-standalone\.corpus-cache\repos\express\node_modules\router\index.js |
| mocha-express-test-err.log | pm | line_number | :183:15, :649:19 |
| mocha-express-test-err.log | pm | error_type | TypeError |
| mocha-express-test-err.log | pm | stack_frame | at C:\Users\henry\AppData\Local\Temp\opencode\rtk-standalone\.corpus-cache\repos\express\test\app.param.js:183:15, at app.handle (C:\Users\henry\AppData\Local\Temp\opencode\rtk-standalone\.corpus-cache\repos\express\lib\application.js:177:15 |
| mocha-express-test.log | vitest | filename | express.json, test\res.download.js |
| mocha-express-test.log | vitest | line_number | :27:8, :504:21 |
| mocha-express-test.log | vitest | error_type | fail, AssertionError |
| mocha-express-test.log | vitest | stack_frame | at Context.<anonymous> (test\res.download.js:27:8, at Object.onceWrapper (node:events:630:28 |
| mocha-express-test-rerun-out.log | vitest | filename | express.json, Users\henry\AppData\Local\Temp\opencode\rtk-standalone\.corpus-cache\repos\express\node_modules\supertest\lib\test.js |
| mocha-express-test-rerun-out.log | vitest | line_number | :504:21, :308:13 |
| mocha-express-test-rerun-out.log | vitest | stack_frame | at Context.<anonymous> (test\res.download.js:40:10, at Context.<anonymous> (test\res.download.js:54:10 |

## Provenance

```
slimout commit: f0eae6ce0aee484512c971149dc1232b2e8a5808
benchmark: 0.4.0
corpus: corpus-1146-187e4f96
os: Windows_NT 10.0.19045 x64
date: 2026-10-10T13:20:13.335Z
```
