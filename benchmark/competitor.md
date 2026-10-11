# Competitor benchmark — RAW vs Slimout vs Rust Token Killer

Measured entries: 795 of 805 (captured: 752, adversarial: 14, synthetic: 29) | iterations: 3 | rust rtk: not found

| Metric | Raw | Slimout (adaptive, library) | Slimout (CLI) | Rust RTK (`log`) |
| --- | --- | ---: | ---: | ---: |
| Median token reduction | — | 0.0% | -12.0% | — |
| Total tokens (795 entries) | 2,796,301 | 1,940,829 | 1,890,365 | unsupported |
| Median latency/op | — | 19.1ms | 282.0ms | — |
| failureIdentity retention | 100% (by definition) | 100.0% (Wilson 97–100%) | 100.0% (Wilson 97–100%) | n/a |
| filePaths retention | 100% (by definition) | 91.6% (Wilson 91–93%) | 87.5% (Wilson 86–89%) | n/a |
| stackFrames retention | 100% (by definition) | 75.4% (Wilson 73–78%) | 52.3% (Wilson 50–55%) | n/a |
| warnings retention | 100% (by definition) | 68.7% (Wilson 64–73%) | 67.5% (Wilson 63–71%) | n/a |
| remediation retention | 100% (by definition) | 99.9% (Wilson 100–100%) | 98.0% (Wilson 98–98%) | n/a |
| errorTypes retention | 100% (by definition) | 99.2% (Wilson 98–100%) | 98.3% (Wilson 97–99%) | n/a |
| Malformed transformations | — | {"broke-valid-json":1} | {"broke-valid-json":2,"emptied-output":3} | {} |

> Memory parity across a JS library call and a Rust binary requires OS counters; deliberately not faked. rust rtk exercised through `rtk log` stdin — its documented static log-filtering path; command-execution subcommands are out of scope for recorded outputs.
