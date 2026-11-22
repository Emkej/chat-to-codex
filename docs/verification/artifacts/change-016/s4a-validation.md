# CHANGE-016 S4a patch cleanup verification

- 2026-11-22: startup cleanup and ordinary patch receipt listing use sequential per-record traversal; maintenance first validates the full store before mutating candidates. The broker initializes cleanup before serving reads.
- `pnpm exec vitest run tests/history-startup.test.ts tests/write-requests.test.ts tests/write-owner.test.ts tests/inbox.test.ts tests/write-request-admin.test.ts --maxWorkers=1` passed 79 tests; `pnpm typecheck` and `git diff --check` passed.
- Real-store coverage exercised startup pruning, original expiry timestamps and 40 near-1 MiB retained patches while forbidding whole-store `list()` materialization. An independent static review identified the original memory issue and found no further major issue after the repair.
