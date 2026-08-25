# SLIMOUT retention on real-world failure logs

Generated: 2026-08-25T06:17:27.369Z

| Case | Parser | Raw | Emitted | Reduction | Critical retained |
| --- | --- | ---: | ---: | ---: | --- |
| corpus/ansi-heavy.log | vitest | 2488 | 608 | 76% | n/a (pass log) |
| corpus/ansi.log | vitest | 115 | 115 | 0% | ✓ 100% |
| corpus/cargo-build-fail.log | cargo | 614 | 178 | 71% | ✓ 100% |
| corpus/diff-4files.log | generic | 5750 | 623 | 89% | ✓ 100% |
| corpus/docker-fail.log | vitest | 168 | 95 | 43% | n/a (pass log) |
| corpus/duplicate-messages.log | vitest | 3462 | 3462 | 0% | n/a (pass log) |
| corpus/eslint-scan.log | eslint | 584 | 574 | 2% | ✓ 100% |
| corpus/generic-fail.log | vitest | 89 | 67 | 25% | ✓ 100% |
| corpus/gha-fail.log | gha | 2002 | 166 | 92% | ✓ 100% |
| corpus/gha-real-fail.log | gha | 406 | 319 | 21% | ✓ 100% |
| corpus/git-conflict.log | vitest | 171 | 96 | 44% | n/a (pass log) |
| corpus/go-fail.log | vitest | 136 | 101 | 26% | n/a (pass log) |
| corpus/gradle-fail.log | vitest | 205 | 177 | 14% | n/a (pass log) |
| corpus/huge-log.log | vitest | 288558 | 2579 | 99% | n/a (pass log) |
| corpus/interleaved-parallel.log | vitest | 3248 | 2353 | 28% | n/a (pass log) |
| corpus/invalid-utf8.log | vitest | 81 | 47 | 42% | n/a (pass log) |
| corpus/json-search.log | vitest | 29241 | 31 | 100% | n/a (pass log) |
| corpus/k8s-crash.log | vitest | 225 | 118 | 48% | n/a (pass log) |
| corpus/malformed-json.log | vitest | 34 | 29 | 15% | n/a (pass log) |
| corpus/malformed-output.log | vitest | 98 | 80 | 18% | n/a (pass log) |
| corpus/massive-stack.log | vitest | 18101 | 1970 | 89% | n/a (pass log) |
| corpus/maven-fail.log | vitest | 176 | 70 | 60% | n/a (pass log) |
| corpus/ndjson.log | vitest | 3213 | 56 | 98% | n/a (pass log) |
| corpus/nested-failure.log | vitest | 217 | 217 | 0% | n/a (pass log) |
| corpus/next-fail.log | vitest | 243 | 103 | 58% | ✓ 100% |
| corpus/next-pass.log | vitest | 380 | 30 | 92% | n/a (pass log) |
| corpus/npm-ci-fail.log | pm | 889 | 845 | 5% | ✓ 100% |
| corpus/npm-fail.log | vitest | 565 | 172 | 70% | n/a (pass log) |
| corpus/npm-pass.log | vitest | 11 | 29 | -164% | n/a (pass log) |
| corpus/partial-truncated.log | vitest | 126 | 89 | 29% | n/a (pass log) |
| corpus/playwright-fail.log | generic | 462 | 222 | 52% | ✓ 100% |
| corpus/pytest-traceback.log | pytest | 649 | 313 | 52% | ✓ 100% |
| corpus/real-git-diff.log | generic | 1831 | 30 | 98% | n/a (pass log) |
| corpus/real-git-log.log | vitest | 432 | 29 | 93% | n/a (pass log) |
| corpus/real-git-status.log | vitest | 5090 | 865 | 83% | n/a (pass log) |
| corpus/real-node-test-fail.log | vitest | 685 | 537 | 22% | n/a (pass log) |
| corpus/real-npm-version.log | vitest | 9 | 29 | -222% | n/a (pass log) |
| corpus/real-tsc-fail.log | tsc | 104 | 103 | 1% | n/a (pass log) |
| corpus/stack.log | vitest | 187 | 187 | 0% | ✓ 100% |
| corpus/terraform-fail.log | vitest | 282 | 93 | 67% | n/a (pass log) |
| corpus/truncated-log.log | vitest | 8188 | 149 | 98% | n/a (pass log) |
| corpus/tsc-fail.log | tsc | 530 | 530 | 0% | ✓ 100% |
| corpus/tsc-pass.log | tsc | 14 | 38 | -171% | n/a (pass log) |
| corpus/unicode.log | vitest | 74 | 74 | 0% | ✓ 100% |
| corpus/unix-paths.log | vitest | 114 | 114 | 0% | n/a (pass log) |
| corpus/unusual-unicode.log | vitest | 88 | 88 | 0% | n/a (pass log) |
| corpus/vitest-fail.log | vitest | 38295 | 505 | 99% | ✓ 100% |
| corpus/vitest-pass.log | vitest | 41412 | 78 | 100% | n/a (pass log) |
| corpus/windows-paths.log | vitest | 171 | 61 | 64% | n/a (pass log) |
| synthetic/tsc-fail (true TS error) | tsc | 146 | 146 | 0% | ✓ 100% |

> Corpus lives in `benchmark/corpus/*.log` (captured real tool outputs). Synthetic tsc-fail uses a true `error TS2322` shape because `npx tsc` in /tmp fails at the wrapper layer.
> CI fails if any critical needle is missing. Use `node benchmark/retention.js [--write]` to refresh `benchmark/retention.md`.
