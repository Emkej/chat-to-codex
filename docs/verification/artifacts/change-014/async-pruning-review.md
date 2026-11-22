# Async command pruning review evidence

2026-11-21. Both probes used the compiled worktree code, local temporary state, and an in-process `CommandRequestService`; no existing broker was contacted. Temporary state was removed after each probe.

1. **Shutdown ordering:** pause the first `visitObserved` call during a `reject`; enqueue `close`, then enqueue `create`; release the scan and await all three operations. The observed completion order was `["closed", "created"]`. The service's close barrier only waits for operations already enqueued ahead of it; create and reject do not check `closing`. The actual broker calls the command service's close before stopping its HTTP server.
2. **Expiry write responsiveness:** populate 300 pending records in a temporary store, advance an injected clock to their expiry, leave the rejection target unexpired, and call `reject` while running a 10 ms interval. One run took 996 ms overall and the maximum timer interval was 660 ms. This isolates the workload containing the synchronous expiry update loop but is not a production percentile or a controlled comparison with a baseline. Each expired record is persisted separately, including fsync.

These probes identify gaps; they do not mutate production code or establish a fix. The retained-history scan benchmark in `action-performance.md` covers a different workload: terminal records with large retained output.

## Follow-up after fixes

The command service now refuses lifecycle writes that acquire the mutex after closing starts, and yields to the event loop between sequential expiry updates/removals. An already-running lifecycle action remains under the mutex, and `close` waits for it; reads remain observational. Tests cover writes queued after shutdown, terminal shutdown, expiry/retention, and a write failure during the expiry batch.

The reproducible [expiry benchmark](expiry-pruning-performance.mjs) repeats three runs with 300 expiring records and a 10 ms broker-process timer. [Before](expiry-pruning-before.json): reject 1,190–1,461 ms, maximum timer intervals 832–1,059 ms. [After](expiry-pruning-after.json): reject 1,162–1,274 ms, maximum intervals 14–19 ms. These are small synthetic samples; they do not bound the latency of a single synchronous filesystem operation or establish production percentiles. All fixtures were cleaned up.

The retained-history CLI benchmark was also repeated: [final raw results](action-performance-final.json). For 300 completed records with 256 KiB per stream, approve took 1,140–1,491 ms and reject 2,140–2,168 ms; the largest timer interval was 22 ms. The earlier run measured approve at 974–1,473 ms and reject at 1,602–1,941 ms. Differences include cache and scheduling variation and do not establish a performance regression from the shutdown/expiry fixes.
