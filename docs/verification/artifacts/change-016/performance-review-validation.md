# CHANGE-016 performance review follow-up

Measurements on 2026-11-22 used isolated synthetic stores in `work/`, Node in WSL, and warm filesystem caches; the stores were removed afterwards. These are single observations, not production latency guarantees.

| Scenario | Before review | After change |
| --- | --- | --- |
| 200 command records, 100 MiB total; first three 10-item history pages | 410 / 429 / 433 ms | 407 / 31 / 31 ms |
| Same command records; initialization | 708 ms | 795 ms |
| Same command records; observed RSS after list or initialization | 180 MiB | 99 MiB |
| 150 retained 1 MiB patches; `getRequest` and a zero-delay timer | 300 ms / 300 ms | 509 ms / 1 ms |
| Search 256 KiB of repeated text for one character | 44 ms, 262,144 match objects | 20 ms, 2 MiB typed match index |

The cache contains only list metadata, is rebuilt when the store fingerprint changes, and rechecks file metadata without rereading bodies. The first page after a change still reads all record bodies and can hit the existing five-second deadline on a sufficiently large history. Patch maintenance yields to the event loop but its total elapsed time still depends on stored body size. GUI timing is a Node microbenchmark, not a WebView latency measurement; stream sanitization is memoized across React renders.

`pnpm exec vitest run --maxWorkers=1` passed 732 tests in 74 files. `pnpm typecheck`, `pnpm build`, Windows `npm test` and `npm run build` passed. GUI test discovery also included copies under the pre-existing Windows task scratch directory. Targeted tests cover cache reuse, invalidation after external creation and in-place rewrite, startup without whole-store materialization, literal Unicode matching and a near-limit dense search.
