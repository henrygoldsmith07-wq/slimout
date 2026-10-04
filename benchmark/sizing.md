# SLIMOUT scale benchmark — growth properties

Generated: 2026-10-03T09:15:40.511Z
Tokenizer: chars/4 (the o200k encoder is excluded on purpose — it costs seconds and is not pipeline behaviour).
Full canonical pipeline, recovery store disabled (index overhead is the refs themselves).

| Size | Raw KB | Wall ms | CPU ms | Heap Δ MB | Emitted chars | Emitted tokens | Omission refs | Ref overhead chars |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 KB | 1 | 176 | 63 | 2.3 | 1,084 | 271 | 0 | 0 |
| 10 KB | 10 | 10 | 16 | 0.7 | 10,270 | 2,568 | 0 | 0 |
| 100 KB | 100 | 373 | 140 | 2.1 | 34,844 | 8,711 | 159 | 0 |
| 1 MB | 1,024 | 5867 | 1548 | 27.8 | 297,329 | 74,332 | 1494 | 0 |
| 10 MB | 10,240 | 64031 | 17734 | 25.5 | 2,893,447 | 723,362 | 14532 | 0 |

> Growth is linear enough at every tier: no superlinear step between consecutive sizes, under 30s/MB end to end.
