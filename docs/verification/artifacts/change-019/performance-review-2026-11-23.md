# CHANGE-019 performance review evidence

Date: 2026-11-23. Measurements are individual synthetic Linux/WSL runs, not
production percentiles. Fixtures were created under `work/` and removed after
each run; they contained no user data or model calls.

- With 1,024 pending records expiring together, invoking proposal creation
  caused synchronous expiration maintenance to take 4,122 ms. The records
  remained retained and the new proposal was rejected at capacity. The clock
  was advanced in the fixture; storage operations used the real filesystem.
- With 1,024 terminal records past the retention cutoff, invoking creation
  synchronously pruned the records in 882 ms. This is a separate single run.
- Loading 1,024 synthetic records with 64 KiB prompts took 251 ms. With an
  explicit garbage collection before and after loading, heap grew by 64.5 MiB
  and RSS by 129.1 MiB. The OS page cache was warm; timings and RSS depend on
  the host and runtime. These are fixture-process deltas, not production RSS.
- Ten `targetDirty` reads of the current repository had median 9.5 ms and
  maximum 12.3 ms. This does not measure Windows/WSL process startup, large
  repositories, or actual GUI end-to-end latency.
- The GUI notification/update call chain was inspected statically; no live
  Windows GUI performance trace was captured.

## After the fixes

- The same 1,024 simultaneously expired pending-record fixture returned from
  the first maintenance slice in 28.8 ms. Background maintenance completed in
  5,337 ms while a 10 ms interval fired 255 times; its largest observed gap was
  105.6 ms. Total work remains synchronous per record and depends on storage;
  the test does not establish a hard responsiveness bound.
- Loading 1,024 records with 64 KiB prompts took 84.9 ms; after explicit
  garbage collection, heap increased by 0.46 MiB and RSS by 7.25 MiB. Prompt
  files are still read and validated at startup, but the catalog keeps only
  metadata. This was one warm-cache run on the same host, not a percentile.
- A broker integration test verifies that agent batch status reads do not
  load the full record or invoke Git, while pending review detail invokes Git.
  Another test covers compatibility with a broker returning the older full
  detail response. Opted-in progress watch tests cover targeted GUI refresh;
  no live Windows GUI performance trace was captured.
- Validation: `pnpm exec vitest run --maxWorkers=2` passed 94 files and 858
  tests, with one skipped. `pnpm typecheck` and backend `git diff --check`
  passed. The default-parallel full run had one writer-lease test failure;
  the same test passed in the two-worker full run. Windows GUI `cargo test`
  passed 40 tests, `npm.cmd test` passed 216 tests, and `npm.cmd run build`
  passed. Real Windows GUI and old-CLI fallback smoke tests were not run.
