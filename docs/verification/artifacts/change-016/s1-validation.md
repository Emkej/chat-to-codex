# CHANGE-016 S1 broker verification

- 2026-11-22, WSL, `main` following `2554ed1`: `pnpm exec vitest run --maxWorkers=1` passed 726 tests in 72 files; `pnpm typecheck`, `pnpm build`, and `git diff --check` passed. A subsequent added boundary assertion passed in `pnpm exec vitest run tests/command-broker.test.ts --maxWorkers=1` (9 tests).
- Real-store tests exercised 20 near-cap patch records and 20 commands with full retained stream tails, cancellation, a deliberately paused scan concurrent with approval, and the same command beyond the public one-hour cutoff through MCP and local history.
- Independent static review found and verified fixes for uncertain command outcomes, pre-spawn running claims, exact cutoff and concurrent detail reads. The reviewer did not run tests independently.
- The installed Windows/WSL workflow smoke and desktop visual acceptance remain S4 and S3 work respectively.
