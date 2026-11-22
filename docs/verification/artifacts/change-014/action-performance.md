# CHANGE-014 command action performance

2026-11-21; Node v24.22.1; isolated broker and synthetic state on the local WSL filesystem. The benchmark executes the compiled CLI against a task-owned broker, then waits until the approved `/usr/bin/true` request reaches `completed`. Each scenario runs three approvals and three rejections. The 10 ms timer and instrumented `prune` calls run inside the broker process. The CLI timing includes Node process startup and the command response; `settled_ms` also includes waiting for a terminal status. Fixture setup and broker startup are outside the measurements. Results: [action-performance.json](action-performance.json); reproducible harness: [action-performance.mjs](action-performance.mjs), after `npm run build`.

| Initial completed history | Approve CLI range | Reject CLI range | Maximum timer interval across actions | Individual prune range |
| --- | ---: | ---: | ---: | ---: |
| 0 records | 562–945 ms | 424–581 ms | 134 ms | 0.2–0.4 ms |
| 30 records, 32 KiB per output stream | 436–667 ms | 430–468 ms | 36 ms | 2.7–11.9 ms |
| 300 records, 256 KiB per output stream | 1,221–3,393 ms | 1,038–1,300 ms | 1,520 ms | 318–1,088 ms |

Each action adds a small terminal record to its scenario, so history grows slightly across runs. A timer interval is not a direct measurement of just the pruning calls; it can include scheduling, garbage collection and other broker work. The first empty-history approval had a 134 ms timer interval despite sub-millisecond pruning, showing background noise. There are only three runs per action, and cache state varies; ranges are not percentiles or production SLAs. Actual history and output-size distributions are unknown: the 30-record case is illustrative and the 300 near-cap case is a stress scenario, not a claim about real usage.

The existing synchronous `list()` used by `prune()` explains the measured large-history stalls. Rejection performs two full traversals in the same lifecycle operation; approval traverses before spawn and again when execution settles. The CLI can report approval as running before completion, so its response time and full completion time must remain distinct. S2's asynchronous inbox reads do not remove these existing action-path stalls.

Potential minimum steps: first evaluate whether the second rejection traversal can be removed without changing expiry/retention semantics, then, if large-history responsiveness is required, change lifecycle pruning to incremental asynchronous traversal while keeping the existing lifecycle mutex, expiry projection, persistence order, error behavior and notification semantics. Verify this against concurrent actions and observations, restart/recovery, expiration and retention, then rerun this same harness. Do not add an index, cache, background queue or separate service solely for this result. No product code was changed as part of this measurement.

## After asynchronous pruning

The same scenarios and three runs per action were repeated after the change. [Raw results](action-performance-after.json). The harness now times asynchronous `prune()` through completion, and waits for both prune calls when reporting the settled time. CLI timing and timer measurement are unchanged.

| Initial completed history | Approve CLI range | Reject CLI range | Maximum timer interval across actions | Individual prune elapsed range |
| --- | ---: | ---: | ---: | ---: |
| 0 records | 340–851 ms | 790–1,134 ms | 83 ms | 1.6–16.1 ms |
| 30 records, 32 KiB per stream | 413–701 ms | 383–452 ms | 22 ms | 21–42 ms |
| 300 records, 256 KiB per stream | 974–1,473 ms | 1,602–1,941 ms | 29 ms | 606–964 ms |

The largest observed timer interval in the stress scenario fell from 1,520 ms to 29 ms. Async traversal yields between records but still parses each record synchronously, and synchronous expiry persistence and removal can still block. The retained two passes preserve the existing lifecycle and retention timing. The stress-scenario rejection CLI range increased from 1,038–1,300 ms to 1,602–1,941 ms; this trades action latency for broker responsiveness and remains subject to the small sample and cache/scheduling variation. This does not establish a production latency distribution or prove long-term behavior. Only task-owned fixture brokers were started and stopped.
