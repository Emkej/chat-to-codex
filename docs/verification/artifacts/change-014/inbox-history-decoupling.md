# Inbox/history reader decoupling

Date: 2026-11-27

## Change

- The inbox registrar delegates to a separate read client; history and the other existing-broker readers import shared identity and bounded transport helpers from that client.
- The inbox-to-history import remains one-way. History no longer imports the module that registers the inbox command.
- The agent detail validator now lives in the existing inbox data contract.
- The watch implementation and its SSE stream/parser were not changed.

## Validation

Before editing, the focused command and broker suite passed: 10 files, 78 tests passed, 1 environment-gated test skipped.

After editing:

- pnpm typecheck: passed.
- The same 10-file suite: 78 tests passed, 1 environment-gated test skipped.
- Re-ran tests/inbox-batch.test.ts with C2C_TEST_WSL=1: 5 tests passed, including the Windows WSL argument-boundary process test.
- git diff --check: passed for tracked changes.

The pnpm commands emitted the global-config warning that globalShims is a pnpm v12 setting ignored by the installed pnpm 11.24.0. It did not affect the checks.

## Process versus in-process evidence

Actual CLI subprocesses against isolated test brokers exercised inbox JSON output/profile selection, history detail/diff arguments and installation identity, watch ready/disconnect and identity events, agent-changes, inbox-batch, and web-manager. The explicitly enabled inbox-batch case also crossed the Windows WSL dispatch boundary.

Direct function and in-process tests covered inbox/history validation, cancellation, timeout, malformed or oversized responses, aggregation and store behavior. Agent-change journal, history route/store tests, and write-request command tests use in-process service or mocked Commander/fetch seams; they do not prove an installed production binary. The full repository suite and installed release binary were not run.
