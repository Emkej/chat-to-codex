# CHANGE-016 S2 CLI and native bridge verification

- 2026-11-22: WSL `pnpm exec vitest run tests/history-cli.test.ts tests/history.test.ts tests/history-integration.test.ts tests/inbox.test.ts tests/inbox-events.test.ts --maxWorkers=1` passed 25 tests; `pnpm typecheck`, `pnpm build` and `git diff --check` passed.
- Windows GUI `main` commit `2d67f28d7409b448961a0c4956e2d0b8c546bb74`: `cargo test --locked --offline` passed 30 tests; `npm test` passed 57 tests. GUI tracked files unrelated to this slice and pre-existing icons/build artifacts were not staged.
- CLI integration used an isolated broker and exercised explicit diff/output, pagination, failure filter, foreign installation, argument validation and malformed broker responses. Native tests covered output bounds, malformed fields, cursor validation and fixed process arguments. Independent static review identified cursor and schema gaps that were fixed and rechecked.
- End-to-end installed Windows/WSL smoke remains S4; these tests do not establish runtime behavior of the installed application.
