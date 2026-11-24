# CHANGE-019 release verification reconciliation

Date: 2026-11-24 (Europe/Bratislava). This is local verification, not a
release approval. Backend implementation base `d315a574d40e0d7b34cc3832887b3b8d77cdbd35`;
GUI `cca1ddc416743e53b219f743925310f3287e4b28`. Test and documentation
follow-ups are uncommitted at the time of this record.

## Acceptance evidence

| Criterion | Evidence and limits |
| --- | --- |
| A1 | `tests/agent-service.test.ts` concurrently approves one proposal and asserts one start; rejected and expired proposals fail. `tests/agent-broker.test.ts` checks actual MCP scope and review-token enforcement. Prior isolated GUI smoke observed a human review and approval. |
| A2 | Target resolution is performed at creation and revalidated at approval. `tests/agent-broker.test.ts` covers cross-target isolation; `tests/agent-service.test.ts` covers unknown and changed targets without a start. |
| A3 | Model discovery and approval validation are in the agent service; `tests/agent-service.test.ts` exercises unsupported model and unsupported effort before thread/turn start. S0 queried actual available models. |
| A4 | Agent service and watch tests check bounded status/progress and metadata isolation; agent store/service tests cover prompt and retention boundaries. Actual isolated broker completion and GUI running/completed state were observed; no latency percentile is claimed. |
| A5 | Service tests assert the durable starting state and native thread mapping before `turn/start`; uncertain start retains the reservation and restart requires explicit resolution. The S0 lost-reply probe remained ambiguous, so it does not prove non-execution. |
| A6 | [S0](s0-preflight.md) records sampled read/write/network/authentication boundaries and an unavailable escalation. The owner accepted isolated auth-file read exposure. One network probe and one escalation scenario do not prove all paths. |
| A7 | `tests/target-reservations.test.ts`, `tests/agent-mutation-reservations.test.ts`, and `tests/command-agent-recovery.test.ts` cover reservations, conflicting mutations and recovery within the accepted detached-descendant boundary. The added deterministic tests exercise actual agent approval blocked at startup against patch and command approvals. |
| A8 | Service tests require authoritative completion/interrupt notifications rather than interpreting interrupt acknowledgement as completion. S0 observed an interrupted synthetic turn; descendant cleanup is not proven. |
| A9 | [Windows/WSL follow-up](windows-wsl-followup-2026-11-23.md) records manual discovery, opening and continuation of a completed external thread, plus the observed live-thread lock and Retry behavior. No general live streaming or immediate discovery guarantee is claimed. |
| A10 | GUI contract and lifecycle tests, prior isolated GUI review/approval/run/completion smoke, and the observed completion toast provide evidence. Visible failure toast and detailed live progress categories have not been manually verified. |
| A11 | `tests/agent-broker.test.ts` and `tests/agent-tools.test.ts` check non-default scope, cross-target denial, no MCP approval and bounded disclosure. |
| A12 | Focused tests cover concurrent approval, mutation reservations, uncertain start/restart, local unblock, expiry/retention, invalid model/effort/target, and MCP denial. The final-pair WSL/Windows notification smoke is recorded below. |

## Checks on 2026-11-24

- Backend `pnpm exec vitest run --maxWorkers=2`: 94 files, 858 passed, one
  skipped on the unchanged implementation base. A second full run after adding
  invalid-model/effort tests passed 860 with one skipped. After adding the
  unknown/changed-target test, focused agent, recovery and reservation checks
  passed: 7 files and 35 tests. After adding agent-start versus patch/command
  contention tests, the two affected files passed all 23 tests.
- Backend `pnpm typecheck`: passed after the final test edit. The full-run
  skipped case in `tests/inbox-batch.test.ts` was subsequently exercised using
  `C2C_TEST_WSL=1 pnpm exec vitest run tests/inbox-batch.test.ts --maxWorkers=2`:
  all five tests passed, including real Windows-to-WSL argument boundaries.
- Windows GUI `npm.cmd test`: 31 files, 325 passed. `cargo test --release`:
  41 passed. The isolated candidate frontend build passed.
- Candidate Rust release build reported `read_result` in `src/ipc.rs` as
  unused (`dead_code`); this warning predates the test-only identity changes
  and remains unresolved. Concurrent Cargo commands briefly waited for build
  locks; both completed.
- The prior Desktop startup output was truncated and not fully reviewed; the
  separately observed pre-existing warning about missing Windows package
  identity was not resolved in this task.

## Final-pair isolated smoke

The GUI candidate is an archive of `cca1ddc` with only test-specific CLI path,
application identity/window title, and singleton changes. It targets an
isolated broker running `d315a57` source and the existing synthetic Codex home.
All 76 other tracked GUI files matched their Git blobs, and each of the three
modified files matched the explicitly expected isolation-only substitutions.
The isolated CLI reported one pending agent and verified inbox coverage. The
task-only Windows shortcut's target and application identity were read back and
verified; the GUI process was responsive with the isolated test window title.
The user subsequently reported that this first window showed WebView
`ERR_CONNECTION_REFUSED` at `127.0.0.1`. The smoke harness had used plain
`cargo build --release`, which left the Tauri development URL active; the
repository's release workflow uses `npm run tauri -- build --no-bundle`.
The isolated candidate was rebuilt through that workflow successfully, with
the previously noted `read_result` warning, and the test window was relaunched.
No agent was approved in the failed window; this setup failure is not a product
smoke pass. With the corrected build the user confirmed local review and
approval of request `ar_a35e81c2c51b17a2ea5e6ab8`, completion, and a visible
Windows notification. An independent isolated CLI read of the same request
reported `kind=agent` and `status=completed`. The request selected
`gpt-6-luna` and `low`. This validates one successful notification, not a
visible failure notification or every notification configuration.
The task-specific GUI and broker were stopped after verification; no matching
test broker or app-server processes remained. The isolated profile, candidate
and shortcut were retained pending safe cleanup.

## Delivery

Backend `main` is locally ahead of its recorded `origin/main`; the remote was
not fetched. GUI and backend release version, release scope, remote push and
publication are not authorized by this record. No production activation or
Stable restart was performed.
