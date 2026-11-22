# CHANGE-016 performance review follow-up

Measurements on 2026-11-22 used isolated synthetic stores in `work/`, Node in WSL, and warm filesystem caches; the stores were removed afterwards. These are single observations, not production latency guarantees.

| Scenario | Before review | After change |
| --- | --- | --- |
| 200 command records, 100 MiB total; first three 10-item history pages | 410 / 429 / 433 ms | 407 / 31 / 31 ms |
| Same command records; initialization | 708 ms | 795 ms |
| Same command records; observed RSS after list or initialization | 180 MiB | 99 MiB |
| 150 retained 1 MiB patches; `getRequest` and a zero-delay timer | 300 ms / 300 ms | 509 ms / 1 ms |
| Search 256 KiB of repeated text for one character | 44 ms, 262,144 match objects | 20 ms, 2 MiB typed match index |

The initial in-memory cache contains only list metadata, is rebuilt when the store fingerprint changes, and rechecks file metadata without rereading bodies. At that stage the first page after a change still read all record bodies; the subsequent persistent-index follow-up below addresses indexed records. Patch maintenance yields to the event loop but its total elapsed time still depends on stored body size. GUI timing is a Node microbenchmark, not a WebView latency measurement; stream sanitization is memoized across React renders.

`pnpm exec vitest run --maxWorkers=1` passed 732 tests in 74 files. `pnpm typecheck`, `pnpm build`, Windows `npm test` and `npm run build` passed. GUI test discovery also included copies under the pre-existing Windows task scratch directory. Targeted tests cover cache reuse, invalidation after external creation and in-place rewrite, startup without whole-store materialization, literal Unicode matching and a near-limit dense search.

## Persistent-index follow-up

After the user authorized the storage change, the same 200-record/100 MiB fixture measured **162 / 26 / 27 ms** for a cold first page and two further pages, and **158 ms** for the first page after one record update. One-time startup validation and rebuilding of the legacy fixture took **854 ms**. These are single WSL measurements with warm filesystem caches. A missing, damaged or unwritable index entry still falls back to reading its authoritative body; a very large legacy store still takes time to rebuild at startup.

The final full backend run passed **741 tests in 74 files**; after a subsequent defensive close-error change, the focused history suite passed **14 tests**, including that added failure case. Typecheck and build passed. An independent static review drove tests for malformed entries, unchanged-timestamp source rewrites, orphan cleanup, index directory substitution, denied cleanup and refusal to approve an aged pending patch. History reads were verified not to repair corrupt index files.

## Second performance review follow-up

On 2026-11-22, single WSL measurements with synthetic stores and warm filesystem caches used the same shapes as the second review. With 8,000 small command records, the first page returned 10 rows in **3,500 ms**, compared with the previous **5,000 ms timeout**; the first and second starts took **8,013 / 7,112 ms**. With 3,000 records, the second start took **2,673 ms** versus **3,651 ms**, and the first page **1,285 ms** versus **2,220 ms**. Command startup still reads every source to verify crash recovery; it no longer rewrites valid index entries.

With 250 retained 1 MiB patches, final individual receipt reads took **115 / 92 ms** versus **870 / 911 ms**; a ten-item receipt list took **231 ms** versus **2,101 ms**. Startup rebuilding that legacy fixture took **888 ms**. Indexed maintenance rereads full source records before changing lifecycle state, and receipt listing loads only its selected complete receipts, rechecking workspace and status against the authoritative record. Missing or invalid indexes fall back to source bodies. Indexed traversal uses at most 16 concurrent source or index reads, and every history page still scans metadata for all records, so sufficiently large stores can still exceed the five-second deadline.

`pnpm exec vitest run --maxWorkers=1` passed **747 tests in 75 files**; typecheck, build and `git diff --check` passed. Independent static review led to source revalidation before command deletion, TTL checks against the source, bounded selection memory, index permission repair, and workspace/status revalidation before returning selected receipts. No production installation was restarted or updated.

## Bounded fallback reads

On 2026-11-22, a WSL synthetic fixture of 64 terminal 1 MiB patch records with no index measured **64 MiB** sampled RSS growth and **230 ms** for traversal. The previous 16-way source fallback measured **173 MiB** RSS growth and **232 ms** on the same fixture shape. These are individual observations, not peak-memory guarantees. Metadata reads remain capped at 16 concurrent operations; source-body fallbacks are capped at two and processed without retaining the rest of a batch. Focused tests cover both limits, cancellation and completion.

For an indexed fixture of 250 terminal 1 MiB patch records, sequential full-source traversal took **845 ms** and the indexed inbox observation took **90 ms**, with no pending records; both measurements used warm WSL filesystem caches. The indexed inbox re-reads selected pending records from their authoritative sources and rejects inconsistent metadata. It still traverses all index entries; an absent or invalid entry falls back to its source.

## Ordered history catalog

With 8,000 small command records and warm WSL filesystem caches, rebuilding the indexes and initializing both services took **9,101 ms**. The first three ten-item pages took **0.50 / 0.25 / 0.11 ms**; a page after one broker-store insertion took **0.07 ms**. The preceding full indexed scan took **3,500 ms** for the first page on the same fixture shape. These are individual observations, not latency guarantees. Startup remains linear in stored records, and fallback observations still scan the store. The user authorized a single broker writer; external edits are reflected only on rebuild. Lifecycle operations and selected detail continue to use authoritative JSON.

An isolated in-memory scaling probe performed 1,000 ten-row seeks, 1,000 updates and 1,000 removals at each size. At 1,000 / 8,000 / 64,000 records, seeks took **10.1 / 7.3 / 7.7 ms**, updates **40.5 / 42.8 / 46.7 ms**, and removals **7.1 / 10.4 / 13.5 ms**, respectively. These totals exclude JSON persistence and startup and are individual Node/WSL measurements.

`pnpm exec vitest run --maxWorkers=1` passed **757 tests in 77 files**; `pnpm typecheck`, `pnpm build`, and `git diff --check` passed. Independent review covered ordered updates, time boundaries, pinned command recovery and fallback. The tests include the agreed external-change-on-rebuild behavior.

## Third performance review follow-up

On 2026-11-22, isolated synthetic WSL stores with warm caches measured the following individual runs:

| Scenario | Before | After |
| --- | ---: | ---: |
| 3,000 terminal records, patch / command inbox | 956 / 969 ms | 0.42 / 0.12 ms |
| 3,000 terminal commands, create / reject | 976 / 1,953 ms | 6.14 / 3.15 ms |
| 250 retained 1 MiB patches, manager counts / concurrently queued receipt | 883 / 919 ms | 0.51 / 4.28 ms |
| 20,000 terminal commands, first service initialization | 21,275 ms | 14,554 ms |
| 3,000 patch records, patch-only history with unavailable command catalog | full fallback traversal | 0.47 ms |

Startup still reads all authoritative command files and is therefore linear; the observed 20,000-record run is below the 20-second broker startup deadline, but larger stores or slower storage can still exceed it. Inbox and manager observations iterate pending metadata, not retained terminal records, and re-read selected sources. Large pending or cleanup sets yield every 256 entries. Fallbacks still perform validated scans and can be slower. These measurements exclude production traffic and are not latency guarantees.

`pnpm exec vitest run --maxWorkers=1` passed **761 tests in 77 files**; `pnpm typecheck`, `pnpm build`, and `git diff --check` passed. Independent review found the initial synchronous pending traversal needed cancellation and event-loop yielding; the corrected path has a focused cancellation test. The two integration fixtures that previously wrote through separate stores now use the broker-owned writer, consistent with the accepted single-writer contract.

## Progress-aware startup follow-up

On 2026-11-22, an isolated WSL fixture contained 40,000 terminal command JSON files and one durable running claim. The real `ensureBrokerRuntime` path spawned its broker, validated the records, rebuilt the catalog and returned a verified runtime in **30,728 ms**: beyond the former fixed 20-second limit. The running claim was reconciled to `interrupted` / `BROKER_RESTART`. The synthetic broker was stopped and its state removed. This is one end-to-end observation, not a latency guarantee.

The default timeout now measures 20 seconds without completed recovery progress; an explicit caller timeout remains absolute. A stalled individual operation can still reach the idle limit. Targeted tests cover valid and invalid progress, a simulated startup beyond 20 seconds, a stalled child, cancellation, catalog batching and a real IPC child continuing after its parent disconnects.

`pnpm exec vitest run --maxWorkers=1` passed **768 tests in 78 files**. `pnpm typecheck`, `pnpm build`, and `git diff --check` passed. Independent review found no remaining concrete IPC or recovery issue.
