# CHANGE-019 CLI coverage compatibility

Date: 2026-11-23, Europe/Bratislava. Backend base `a94301e`; GUI base
`f9a568f`. A dedicated Windows build, isolated broker installation and synthetic
pending request were used. No model turn was run; the existing task-local Codex
home and synthetic worktree were reused. The production Inbox was not restarted.

## Results

- New GUI, new CLI and agent-aware broker: GUI displayed `1 pending` and the
  synthetic agent request. The CLI's opt-in snapshot field was `true`.
- New GUI, CLI `20188f3` and agent-aware broker: GUI displayed `— pending`,
  explicitly warned that agent coverage may be incomplete, and showed no
  visible pending requests although the broker held one synthetic agent. The
  screenshot was inspected; the banner and controls were readable and not
  clipped at the observed window size.
- New GUI, earlier agent-aware CLI `a94301e` and agent-aware broker: GUI
  displayed the synthetic agent but conservatively showed `— pending` and the
  warning because that CLI lacks the new option.
- Previously established: old CLI's unfiltered mixed history may fail when
  agent history exists; filtered patch history succeeds. This change does not
  merge independent pages or claim full mixed history for an old CLI.
- Backend `vitest run tests/inbox.test.ts tests/history-cli.test.ts`: 2 files,
  16 tests passed. Backend `tsc --noEmit` passed. Windows GUI `npm test`: 10
  files, 95 tests passed. `cargo test --release`: 41 passed. `npm run build`
  passed. Independent review found no remaining critical issue in the final
  opt-in design; the unflagged retry can add latency on failed observations.

The smoke verifies the visible compatibility warning, not notification display
or Desktop WSL-agent discovery. Those release gates remain open. The original
follow-up evidence in the main checkout is a task-owned untracked file and is
not included in this commit.
