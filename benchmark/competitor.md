# Competitor benchmark — RAW vs Slimout vs Rust Token Killer

Corpus: 25 captured outputs (synthetic 25) | iterations: 1 | rust rtk: rtk 0.42.4

| Metric | Raw | Slimout (adaptive, library) | Slimout (CLI) | Rust RTK (`log`) |
| --- | --- | ---: | ---: | ---: |
| Median token reduction | — | 26.9% | 11.7% | 38.2% |
| Total tokens (25 entries) | 40,563 | 1,804 | 2,239 | 1,629 |
| Median latency/op | — | 4.2ms | 1811.1ms | 70.1ms |
| failureIdentity retention | 100% (by definition) | 100.0% (Wilson 51–100%) | 100.0% (Wilson 51–100%) | 25.0% (Wilson 5–70%) |
| filePaths retention | 100% (by definition) | 54.5% (Wilson 43–66%) | 59.1% (Wilson 47–70%) | 33.3% (Wilson 23–45%) |
| stackFrames retention | 100% (by definition) | 93.3% (Wilson 70–99%) | 93.3% (Wilson 70–99%) | 20.0% (Wilson 7–45%) |
| warnings retention | 100% (by definition) | 75.0% (Wilson 30–95%) | 100.0% (Wilson 51–100%) | 100.0% (Wilson 51–100%) |
| remediation retention | 100% (by definition) | 62.5% (Wilson 31–86%) | 87.5% (Wilson 53–98%) | 37.5% (Wilson 14–69%) |
| errorTypes retention | 100% (by definition) | 100.0% (Wilson 86–100%) | 100.0% (Wilson 86–100%) | 87.0% (Wilson 68–95%) |
| Malformed transformations | — | {"broke-valid-json":1} | {"broke-valid-json":2} | {"broke-valid-json":2} |

> Memory parity across a JS library call and a Rust binary requires OS counters; deliberately not faked. rust rtk exercised through `rtk log` stdin — its documented static log-filtering path; command-execution subcommands are out of scope for recorded outputs.
