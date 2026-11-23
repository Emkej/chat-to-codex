# CHANGE-019 S0 preflight

Date: 2026-11-23

Scope: unauthenticated local App Server preflight in a temporary isolated
`CODEX_HOME` under `work/`. No model turn or live profile was used; the
temporary directory and process were removed after the probe.

- Installed CLI: `codex-cli 0.170.0`; `codex app-server` defaults to stdio.
- JSON-RPC `initialize` and `initialized`: passed on Linux.
- `account/read`: no account; OpenAI authentication required.
- `model/list`: passed; `gpt-6-luna` and `low` reasoning effort were listed.
  No model was invoked.

## Authenticated isolated probe

The owner authorized an isolated test profile and signed in using device auth.
The App Server ran with a dedicated `HOME` and `CODEX_HOME`, a minimal process
environment, a disposable detached Git worktree, `workspace-write`, and
approval policy `never`. All five synthetic turns selected `gpt-6-luna` with
`low` effort; no existing account history was inspected.

- A synthetic turn completed; a fresh App Server process listed and resumed the
  same synthetic thread and completed a follow-up.
- A synthetic command read a non-secret fixture outside the worktree, but could
  not write beside it; it could write inside the worktree. The isolated Codex
  `auth.json` was readable by the sandboxed command (contents were not read).
- A TCP connection to `1.1.1.1:443` failed with `EPERM` in the sandbox while the
  same connection succeeded from the host. This is one direct network check,
  not proof covering every possible network path.
- Neither `OPENAI_API_KEY` nor `CODEX_ACCESS_TOKEN` was present in the command
  environment. No claim is made about other environment variables or secrets.
- Interrupting a synthetic `sleep` produced `interrupted`; after another server
  restart `thread/read` returned the five recorded turn statuses, including the
  interruption. This does not prove descendant-process cleanup.
- On 2026-11-23 the owner accepted the observed risk that a locally approved
  agent can read the isolated Codex authentication file. This decision does not
  approve other, unobserved privilege boundaries.
- In one simulated lost-reply window, `turn/start` returned successfully; the
  client discarded the reply and immediately killed its App Server. A fresh
  server read the synthetic thread as `notLoaded`, with only the prior five
  turns present. The test cannot establish whether the accepted turn ran, so
  absence from this read is not proof that replay would be safe.
- With `approvalPolicy: never`, a synthetic request for escalation produced no
  server approval request and no command execution; the agent reported that
  escalation was unavailable. This does not exercise every server-initiated
  approval type.

Remaining S0: Windows WSL-agent Desktop discovery/open/resume and live-thread
behavior, other server-initiated approval types, and broader reconciliation
cases including a crash before turn ID persistence. The installed Computer Use
policy prohibits automating the ChatGPT Desktop UI, so the Desktop check needs
a permitted manual route. These results do not by themselves establish S0
completion or release readiness.

## Initial implementation checks

- `pnpm exec vitest run tests/agent-store.test.ts tests/target-reservations.test.ts`:
  passed, 7 tests. These cover the isolated store and in-process reservation
  primitives, not integration with the broker or runtime recovery.
- `pnpm typecheck`: passed.
- `git diff --check`: passed for tracked changes. The Desktop interoperability
  release gate and all end-to-end acceptance criteria remain open.
- A separate isolated `gpt-6-luna`/`low` smoke exercised the new service through
  the installed App Server: approval returned `running`, then a matching native
  completion event persisted `completed`. It did not exercise MCP, GUI,
  restart recovery or concurrent mutation integration end to end.

## Implementation validation (2026-11-23)

- `pnpm test`: 93 test files passed; 843 tests passed and one was skipped.
- `pnpm typecheck` and backend `git diff --check`: passed.
- An isolated broker smoke using `gpt-6-luna`/`low` rejected approval without
  a local review token, accepted the reviewed request, and reached `completed`.
  This used a task-local profile and did not exercise the Windows GUI.
- Windows GUI `cargo test`: 35 tests passed. `npm.cmd test`: 20 files and
  212 tests passed. `npm.cmd run build`: passed.
- Windows Desktop thread interoperability remains a pre-release manual gate,
  as agreed with the owner. A real Windows GUI notification smoke also remains
  distinct from the automated contract and unit tests.

## Incremental notification work

- Final backend `pnpm test`: 94 files passed, 847 tests passed and one skipped;
  `pnpm typecheck` and backend `git diff --check`: passed.
- Windows GUI `cargo test`: 39 passed, including batch validation and clearing
  a verified-inactive unknown agent without a completion notification.
- Cursor-based discovery uses per-record durable sequences and a durable
  broker epoch. The GUI persists a per-installation cursor after processing
  changes; retained updates survive broker and GUI restarts. Pruned records are
  not replayed. A new or unrecognized epoch baselines active records without
  replaying old terminal notices.
- Notifications are at least once across a crash in the narrow interval after
  submission to Windows and before the delivery marker is persisted. A real
  Windows GUI notification smoke remains outstanding.
- The local CLI integration test exercised the authenticated broker endpoint,
  a saved cursor, broker restart, and retained completion without a model turn.

## Code-review fixes (2026-11-23)

- `pnpm test`: 94 files passed; 853 tests passed and one was skipped.
  `pnpm typecheck` and backend `git diff --check`: passed. A prior parallel
  run had port/lease test failures; the affected tests and the full rerun passed.
- Windows GUI `cargo test`: 40 tests passed; `npm.cmd test`: 214 tests passed;
  `npm.cmd run build`: passed.
- Focused tests cover nested reservation overlap, catalog admission and cached
  reads, coalesced discovery, bounded progress and its trailing invalidation,
  and command reconciliation when agent discovery first encounters capacity.
- The agent catalog accepts at most 1,024 retained records per installation;
  it rejects additional proposals rather than shortening the retention period.
  Existing state above the cap remains readable and blocks new proposals until
  enough records expire.
- A live Windows GUI notification smoke and the separately agreed Desktop
  interoperability gate remain unverified.
