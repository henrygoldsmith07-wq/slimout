# Competitor benchmark — RAW vs Slimout vs Rust Token Killer

Measured entries: 795 of 805 (captured: 752, adversarial: 14, synthetic: 29) | iterations: 3 | rust rtk: rtk 0.42.4

| Metric | Raw | Slimout (adaptive, library) | Slimout (CLI) | Rust RTK (`log`) |
| --- | --- | ---: | ---: | ---: |
| Median token reduction | — | 50.6% | 9.7% | 30.9% |
| Total tokens (795 entries) | 2,799,095 | 1,526,638 | 1,022,087 | 113,600 |
| Median latency/op | — | 2.8ms | 1170.5ms | 50.6ms |
| failureIdentity retention | 100% (by definition) | 89.1% (Wilson 82–94%) | 93.6% (Wilson 87–97%) | 2.7% (Wilson 1–8%) |
| filePaths retention | 100% (by definition) | 76.0% (Wilson 74–77%) | 67.9% (Wilson 66–69%) | 23.4% (Wilson 22–25%) |
| stackFrames retention | 100% (by definition) | 99.1% (Wilson 98–100%) | 75.4% (Wilson 73–78%) | 1.8% (Wilson 1–3%) |
| warnings retention | 100% (by definition) | 85.3% (Wilson 82–88%) | 66.7% (Wilson 62–71%) | 25.9% (Wilson 22–30%) |
| remediation retention | 100% (by definition) | 44.3% (Wilson 44–45%) | 28.4% (Wilson 28–29%) | 0.4% (Wilson 0–1%) |
| errorTypes retention | 100% (by definition) | 97.5% (Wilson 96–98%) | 97.9% (Wilson 97–99%) | 90.5% (Wilson 89–92%) |
| Malformed transformations | — | {"broke-valid-json":1} | {"broke-valid-json":2} | {"broke-valid-json":2} |

> Memory parity across a JS library call and a Rust binary requires OS counters; deliberately not faked. rust rtk exercised through `rtk log` stdin — its documented static log-filtering path; command-execution subcommands are out of scope for recorded outputs.
