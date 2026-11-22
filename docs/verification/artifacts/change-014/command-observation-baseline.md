# CHANGE-014 command observation baseline

2026-11-21. Source: `src/command-requests/store.ts` at base commit `385e1c9`. An isolated synthetic store contained 300 valid completed records, each with 256 KiB stdout and 256 KiB stderr. Three consecutive calls to the existing synchronous `CommandRequestStore.list()` were timed using `performance.now()`. A zero-delay timer scheduled immediately before each call measured event-loop delay. The temporary store was removed after measurement.

| Run | Read duration | Timer delay |
| --- | ---: | ---: |
| 1 | 436.7 ms | 438.9 ms |
| 2 | 362.9 ms | 363.8 ms |
| 3 | 309.5 ms | 309.9 ms |

This synthetic warm-cache measurement is not a production workload distribution. It demonstrates that the current synchronous full-history read can block the event loop for hundreds of milliseconds under retained-output load, supporting the specified bounded incremental asynchronous observation path. It does not measure that proposed path or establish its responsiveness.

Follow-up: `tests/inbox.test.ts` traversed 160 completed records with the same
256 KiB per retained stream through the real broker and new async path. On this
run the full CLI observation took 334 ms; a 10 ms interval fired 33 times and
its maximum observed interval was 12 ms. A later regression run under parallel
test load took 470 ms, with 41 ticks and an 18 ms maximum interval. The fixture is smaller than the
baseline and these numbers are not a direct throughput comparison. The test
also cancelled an in-progress read and compared persisted record hashes.
