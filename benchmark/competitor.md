# Competitor benchmark — RAW vs Slimout vs Rust Token Killer

Measured entries: 795 of 805 (captured: 752, adversarial: 14, synthetic: 29) | iterations: 3 | rust rtk: not found

| Metric | Raw | Slimout (adaptive, library) | Slimout (CLI) | Rust RTK (`log`) |
| --- | --- | ---: | ---: | ---: |
| Median token reduction | — | 0.0% | 0.0% | — |
| Total tokens (795 entries) | 2,144,959 | 1,233,122 | 1,290,624 | unsupported |
| Median latency/op | — | 6.0ms | 3296.2ms | — |
| failureIdentity retention | 100% (by definition) | 100.0% (Wilson 97–100%) | 100.0% (Wilson 97–100%) | n/a |
| filePaths retention | 100% (by definition) | 93.6% (Wilson 93–94%) | 90.6% (Wilson 90–92%) | n/a |
| stackFrames retention | 100% (by definition) | 89.3% (Wilson 88–91%) | 51.3% (Wilson 49–54%) | n/a |
| warnings retention | 100% (by definition) | 99.8% (Wilson 99–100%) | 78.3% (Wilson 74–82%) | n/a |
| remediation retention | 100% (by definition) | 100.0% (Wilson 100–100%) | 99.8% (Wilson 100–100%) | n/a |
| errorTypes retention | 100% (by definition) | 100.0% (Wilson 100–100%) | 98.8% (Wilson 98–99%) | n/a |
| Malformed transformations | — | {} | {"emptied-output":4} | {} |

> Memory parity across a JS library call and a Rust binary requires OS counters; deliberately not faked. rust rtk exercised through `rtk log` stdin — its documented static log-filtering path; command-execution subcommands are out of scope for recorded outputs.
