# Same-host benchmark results

| Mode | Attempts | Detections | Early failures | Misses | Correct passes | False alarms | Errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| open-qa program agent | 72 | 24/24 | 0 | 0 | 48 | 0/48 | 0 |
| open-qa YAML replay | 108 | 12/36 | 0 | 24 | 70 | 0/70 | 2 |
| Playwright L0 | 108 | 36/36 | 0 | 0 | 72 | 0/72 | 0 |

Counts reconcile with the verdict and failure step of each of the 288 [aggregate run rows](openqa.json) and the corresponding [run receipts](runs/). Each cell below gives correct results on the original, mutant, and benign variants respectively. The program agent had two attempts per variant. Replay and Playwright had three.

| Scenario | Program agent | YAML replay | Playwright L0 |
| --- | --- | --- | --- |
| BookStack create book | 2 / 2 / 2 | 3 / 3 / 3 | 3 / 3 / 3 |
| BookStack create sort rule | 2 / 2 / 2 | 3 / 0 / 3 | 3 / 3 / 3 |
| BookStack delete book | 2 / 2 / 2 | 3 / 0 / 3 | 3 / 3 / 3 |
| BookStack search | 2 / 2 / 2 | 3 / 3 / 3 | 3 / 3 / 3 |
| BookStack settings | 2 / 2 / 2 | 3 / 3 / 3 | 3 / 3 / 3 |
| BookStack update book | 2 / 2 / 2 | 2 / 3 / 2 | 3 / 3 / 3 |
| Invoice Ninja create invoice | 2 / 2 / 2 | 3 / 0 / 3 | 3 / 3 / 3 |
| Invoice Ninja disable quotes | 2 / 2 / 2 | 3 / 0 / 3 | 3 / 3 / 3 |
| Invoice Ninja stop recurring invoice | 2 / 2 / 2 | 3 / 0 / 3 | 3 / 3 / 3 |
| Invoice Ninja view invoice details | 2 / 2 / 2 | 3 / 0 / 3 | 3 / 3 / 3 |
| Invoice Ninja view products | 2 / 2 / 2 | 3 / 0 / 3 | 3 / 3 / 3 |
| Invoice Ninja view quote details | 2 / 2 / 2 | 3 / 0 / 3 | 3 / 3 / 3 |

The two YAML errors were the original and benign versions of BookStack update book in round three. Each had a model-stream interruption during fallback and no failed typed check. Details are in the corresponding `cause.json` files.

| Mode | Median wall time | p90 | Maximum | Known model cost |
| --- | ---: | ---: | ---: | ---: |
| Program agent | 79.886 s | 319.899 s | 422.548 s | $16.1965 |
| YAML replay | 20.615 s | 91.800 s | 166.263 s | $7.8950 |
| Playwright L0 | 2.759 s | 7.929 s | 12.853 s | $0 |

Recording replay actions added $2.6237 of known model cost and 655.74 seconds across 12 recordings. The [Browser Use timing exercise](browser-use-timing/) had 12 usable original runs out of 15 launches, including three earlier zero-request socket startup errors. Its usable median was 89.46 seconds. The costing formula and limits are described in the [benchmark README](../README.md).
