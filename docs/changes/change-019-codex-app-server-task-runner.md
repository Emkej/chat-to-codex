# CHANGE-019: Codex App Server Task Runner via C2C

- **Status:** Implemented locally — isolated WSL/Desktop and GUI verification recorded; final release verification and delivery pending
- **Date:** 2026-11-22
- **Owner:** chat-to-codex broker/MCP and Windows GUI (`chat-to-codex-gui`); GUI integration is mandatory for MVP
- **Related:** SPEC-004, CHANGE-014/015/016/017
- **Direction:** WSL2 Codex App Server, existing broker, native Codex sessions; Windows-native runner deferred

## 1. Problem and outcome

ChatGPT can inspect C2C workspaces and submit patch or command requests, but cannot delegate a long-running Codex task, monitor it or continue its session without a manual handoff. The existing approved-command tool is an explicitly approved one-shot execution with a ten-minute limit, not a reusable Codex session runner.

**Goal:** Submit a Codex task from ChatGPT for an exact C2C workspace/worktree, select a supported model and reasoning effort, approve/reject execution in the existing Windows C2C GUI, observe progress and completion/failure notifications there and retrieve results through MCP. Permit subsequent locally approved turns in the same Codex thread. Aim to open completed sessions in the Windows Codex app running its agent in WSL, subject to a real interoperability POC.

No new general-purpose remote shell, agent framework, database or execution service.

## 2. Verified baseline

- On 2026-11-22, C2C main was inspected at 58d7517 with unrelated dirty changes. Preserve them.
- The broker already owns workspace/worktree validation, MCP scopes, pending patch/command approvals, local admin APIs, and desktop watch invalidations.
- The current Inbox/CLI/Tauri contracts accept only `patch` and `command` (`src/inbox/contract.ts`, `src/cli/inbox.ts`, `chat-to-codex-gui/src-tauri/src/contract.rs`); agent requests need an explicit backward-compatible extension. The accepted desktop notification-actions ADR permits direct patch/command approval without opening detail; this behavior must not silently extend to agents.
- Existing write and command lifecycle mutexes are separate. Their installation writer lease identifies the single broker owner, but does not prevent simultaneous mutations to the same worktree.
- Existing SPEC-004 commands require local approval and do not expose a remote command executor. Codex must not bypass that trust boundary.
- Official Codex App Server supports initialize, model/list, thread/start, turn/start, thread/resume, thread/list, turn/interrupt, status notifications and approval requests. Model and reasoning effort can be selected per turn.
- Windows Codex Desktop supports a WSL agent environment, but separate App Server sessions appearing/opening reliably in the GUI remains unverified.
- Sources: https://learn.chatgpt.com/docs/app-server and https://learn.chatgpt.com/docs/windows/windows-app

## 3. Decisions and MVP scope

1. **Runtime:** Launch/supervise the installed WSL2 Codex App Server via the existing broker, using a local process transport; never expose App Server itself over public or private network endpoints.
2. **Target:** Only a selected registered, revalidated C2C workspace or derived worktree. No raw cwd paths supplied by remote clients, silent fallback to main, or automatic worktree creation. Report dirty trees; never reset user work.
3. **Model:** Query model/list dynamically. Use native supported model/effort choices and defaults. Invalid combinations fail before starting.
4. **Asynchrony:** Task proposal and observation are separate MCP operations. Creating a proposal returns a stable `ar_<24 hex>` ID promptly and starts no process; the same ID identifies that one turn and its local approval request. Later observations return status/results without holding MCP open for execution.
5. **Identity:** Persist only bounded C2C proposal/approval/lifecycle metadata and the native Codex `threadId`/`turnId` mapping, not a second transcript. Each follow-up creates a new `ar_` approval request attached to the original native thread. Codex remains the conversation-history authority.
6. **Follow-up:** Permit a new turn in a recorded, idle Codex thread after revalidating target and authorization. Do not silently switch model provider or worktree.
7. **Concurrency:** At most **one C2C-managed active agent turn per installation** in MVP; no queue or parallel agent scheduler. Also prevent broker-owned patch applies and command execution/capture from overlapping an agent turn **on the same resolved worktree**, subject to [the accepted detached-descendant boundary](../adr/agent-command-overlap-boundary.md). Implement one narrow broker-owned target reservation/atomic transition shared by agent, patch and command paths; existing command-only global limit stays intact. Preserve the existing installation writer lease for the broker's lifetime, including during agent turns. Hold only short critical sections for claims/releases; never hold a shared mutex or critical section across the full agent run. Retain reservations while completion is uncertain. External/manual edits remain outside this guarantee.
8. **Outputs and retention:** Prompt maximum 64 KiB, bounded metadata and final summary (maximum 8 KiB), bounded progress snapshots (no raw event backlog), one-hour pending expiry, and 30-day C2C terminal metadata retention measured from the most recent turn resolution. At most 1,024 agent records are retained per installation; creation fails explicitly when full rather than evicting records before their retention cutoff. Pruning a thread's final C2C mapping means C2C no longer offers follow-up for it; native Codex history is untouched. Status/result is available only under the agent capability; general lists and watch notifications contain minimal non-sensitive metadata. Progress is an ephemeral activity category and bounded count, not raw commands or output. Treat model-written summaries as untrusted and potentially sensitive; do not include raw logs, diffs, command output or transcripts in those surfaces.
9. **Windows GUI (MVP requirement):** Extend the existing single Inbox, watch and native CLI/Tauri contract with `agent` requests, strict `ar_` ID validation and new agent detail/action/status payloads; keep existing `patch` and `command` behavior unchanged. Require the full immutable prompt, exact target, model, effort, effective sandbox and privilege warning in the selected detail **before agent Approve**. Agent notifications can open that detail or announce completion/failure, **never direct-approve execution**; retain the accepted direct notification actions for patches/commands. Show running/terminal statuses and bounded result summary, but no full Codex transcript viewer or second frontend.
10. **Mobile:** Existing private mobile manager may show read-only task metadata if separately approved for that view; no agent execution approval or log visibility by default.

## 4. Privileged start and approvals — explicit policy gate

A Codex agent allowed to edit files and execute sandbox-permitted commands is **more powerful than a patch proposal**. Enabling it through generic workspace.read/write scopes would circumvent C2C's existing local-execution boundary.

**Agreed first-release policy:** Introduce a single non-default `agent.task` MCP scope for model discovery, proposal creation, observation/results, follow-up proposals and interrupting an already authorized C2C turn. Neither `workspace.read`, `workspace.write` nor `workspace.command` implicitly grants it. The scope never grants local approval or direct spawning: a locally approved `ar_` request is the only start authority. Explicit owner approval in the Windows C2C GUI (local CLI fallback) authorizes exactly one immutable request; Reject starts nothing. Authorization, expiration, target revalidation and the one-time claim are enforced in the broker, not the renderer or CLI. The full prompt, target, model, effort and effective sandbox/privilege warning must be shown before approval; a changed or expired proposal must be re-proposed. Follow-up turns each need a fresh proposal and local approval. An MCP interrupt may stop only the associated C2C-managed turn; it does not authorize a new turn or change the target. This is distinct from SPEC-004 command approval.

Run authorized tasks with Codex `workspace-write` and a non-escalating approval configuration verified in S0; disable agent network access by default where the installed Codex runtime supports it. The actual effective read, write and network boundaries must be validated, not inferred from the sandbox name: `workspace-write` must **not** be described as protecting all files outside the workspace from reads. Do not pass broker admin tokens, OAuth credentials, or unrelated secrets to the child environment; allow only the runtime environment needed for Codex to start. Inspect the real Codex authentication/home dependency in S0, document unavoidable credential exposure, and fail release if the effective privilege boundary is unacceptable. Never automatically approve server-initiated command, file, network or permission escalations. If a turn cannot proceed, report that instead of escalating. Existing SPEC-004 command restrictions remain unchanged.

Automatic ChatGPT-triggered execution and phone-based approval are deferred, not assumed safe because the Web Manager is private. Any relaxation needs a separately authorized security decision.

**Local trust boundary (owner decision, 2026-11-23):** Processes running under the owner's local Windows/WSL account are trusted as the local user. They can access the local broker admin credential and may emulate local review; this design does not protect against a malicious process with that account's privileges. The normal desktop path validates and displays the full detail and requires confirmation; its review capability stays in the native bridge. The CLI's interactive path displays the detail and asks for confirmation. A broker-issued review capability binds machine approval to that immutable detail, but cannot prove that a human actually read it. Remote MCP clients cannot obtain local approval authority.

## 5. Lifecycle and failure semantics

- Maintain pending, starting, running, completed, failed, interrupted and unknown/reconciling outcomes. An agent claim of success is not proof of tests or file changes; verify through existing C2C git/inspection tools.
- An agent proposal is durable before return; it cannot start before local approval. At approval, atomically claim its one execution attempt and the global agent slot plus same-target mutation reservation **before** any App Server start call. For a first turn, durably save `threadId` after `thread/start` and **before** `turn/start`; durably save `turnId` when returned, before claiming a confirmed successful start. Use the same ordering for follow-ups with their existing thread mapping. Never treat a lost response as permission to start a replacement turn.
- **Minimal restart recovery:** On broker/App Server restart, load durable claims/mappings and query Codex's authoritative thread/turn state where supported. A crash after `turn/start` but before `turnId` persistence remains `unknown` unless native state proves the outcome; no heuristic matching or automatic replay. Do not automatically resume, retry, create a replacement turn, or infer success from process exit. Keep the global agent slot and relevant same-target mutation reservation blocked until the prior turn is conclusively inactive, or an explicit local operator resolution verifies no active turn remains. No background restart supervisor or automated recovery engine.
- Native `turn/interrupt` is best effort; report a terminal outcome only after authoritative observation. Interrupt does not undo edits or prove descendant subprocesses were terminated.
- Short atomic reservation transitions also guard patch approval/application and command approval/start on the same resolved worktree; the services keep their existing individual lifecycles and the broker retains its installation writer lease for its lifetime. Never hold a shared async mutex or critical section throughout a long turn. Reject competing operations as busy; do not queue them.
- No implicit Git commit, push, deployment, automatic retries or unrelated repository mutations.

## 6. S0: Mandatory interoperability/security POC

Before implementation, use a disposable WSL Git worktree and record:

1. Installed Codex/App Server availability, authentication, protocol version, model/list and effort options.
2. Harmless workspace-write turn, lifecycle events, saved native thread ID, restart, resume and follow-up turn.
3. Actual `workspace-write` read/write boundaries, default network behavior, authentication/environment inheritance and escalation behavior when user interaction is unavailable. Using disposable fixtures, attempt to read a secret-like file outside the worktree and write outside the authorized root; record what is actually denied or allowed, without touching real secrets. No silent approval.
4. Before release, test Windows Codex Desktop set to **WSL agent**: does an externally created completed thread appear, open and resume? Record live-thread behavior separately. A valid native thread does not guarantee Desktop discovery. The owner authorized moving this Desktop check out of the pre-implementation gate on 2026-11-23; it remains a release gate.
5. Interrupt/process-exit behavior and what authoritative native evidence is available to reconcile a lost start reply or a crash between `turn/start` and saving `turnId` without rerunning. Record any ambiguity and the evidence an operator would need to establish that no turn remains active. Verify the implemented fail-closed `unknown` handling and explicit local recovery in S1/S4, not in this pre-implementation POC.

Record the observed read, write, network, authentication and environment boundaries and obtain an explicit owner decision on whether their combined exposure is acceptable before authorizing implementation. The owner accepted the observed authentication-file read exposure on 2026-11-23; see [S0 evidence](../verification/artifacts/change-019/s0-preflight.md). If Desktop handoff fails, preserve native thread IDs and accurate C2C outcomes; **do not** add cross-OS CODEX_HOME syncing or session-file hacks. Record a separate owner decision on whether that limitation blocks product rollout. If App Server behavior differs materially, revise this CHANGE before implementation.

## 7. Proposed delivery

- **S0 — POC:** Validate Codex behavior and explicit execution policy, without remote task APIs or edits to live projects.
- **S1 — Broker:** Small Codex adapter, durable `ar_` request/thread mapping, bounded metadata/retention, one global agent slot, shared same-target reservation at existing mutation entry points, validated targets, owner-approved one-time start and conservative restart reconciliation (no automatic resume/retry).
- **S2 — MCP:** One explicit non-default `agent.task` scope for bounded model discovery, create, observe/result, follow-up proposal and interrupt. No remote approval/start operation; retain existing broker ownership.
- **S3 — Windows GUI (required for MVP):** Extend the **existing** Inbox broker read, CLI schema, Rust/Tauri contract and renderer to recognize `agent` without altering patch/command flows. Keep one watch and bounded snapshots; new agent request approval is available only after full selected-detail review and explicit confirmation, not from notification action buttons. Reuse the narrow allowlisted CLI/native bridge; never give the renderer arbitrary process execution or broker credentials. Show running/final status and native completion/failure notifications. No second task frontend or agent chat UI. MVP is incomplete without S3.
- **S4 — Docs/verification:** Update architecture/security/MCP docs; preserve SPEC-004, desktop history, existing notification-actions ADR and mobile trust boundaries. Focused broker/API/CLI/GUI tests plus one real WSL/Windows smoke.

## 8. Acceptance criteria

| ID | Acceptance |
| --- | --- |
| A1 | Proposing a task returns its stable `ar_` ID and starts no process; only an explicitly locally approved immutable one-turn request may start. Duplicate approvals, expired proposals and stale targets fail closed. |
| A2 | Workspace/worktree identity is revalidated and constrained; stale, foreign or ambiguous targets fail closed. |
| A3 | Model/effort options come from Codex; invalid values cannot start an agent. |
| A4 | MCP responds promptly with stable per-turn task identity, and later returns truthful bounded progress and terminal outcomes. Prompt/metadata/result limits, one-hour expiry and 30-day metadata retention are enforced. |
| A5 | Durable claim before any start, persisted `threadId` before `turn/start`, and persisted `turnId` when returned support approved follow-up turns. A lost response/crash after `turn/start` never triggers duplicate execution; unknown state conservatively blocks the agent slot until authoritative or explicit local resolution. |
| A6 | S0 records actual write, read, network, authentication and environment exposure for the effective Codex sandbox; no escalation is auto-approved and no broker secrets are intentionally inherited by Codex. |
| A7 | Only one active C2C agent turn per installation and no overlap with broker-owned patch or command execution/capture on its resolved worktree, within the accepted detached-descendant boundary; atomic races at approve/start and unknown/restart behavior are tested without a shared mutex or critical section held for the turn. The broker retains its existing installation writer lease for its lifetime. |
| A8 | Cancel and failures report authoritative outcomes; incomplete runs are not mislabeled success or rolled back. |
| A9 | Desktop session visibility/open/resume are actually tested in WSL mode and only promised when confirmed. |
| A10 | Existing Windows GUI/Inbox/CLI/Tauri contracts support `agent` IDs, complete immutable detail before Approve/Reject, running/final status, bounded result detail and completion/failure notifications via the existing watch. Direct notification approval stays supported only for existing patch/command types. Existing reads, history, desktop watch and mobile security boundaries remain intact. |
| A11 | `agent.task` is non-default; clients without it cannot create, inspect or interrupt agent tasks. With it, clients still cannot locally approve or launch agents. Result summaries and watch/list notifications obey their distinct visibility limits. |
| A12 | Focused verification covers double approval, agent/patch and agent/command races, restart in ambiguous start windows, operator unblock, expiry/retention, invalid target/model, unauthorized MCP calls and one end-to-end WSL + Windows GUI notification path. |

## 9. Open decisions and boundaries

### Mixed CLI compatibility (owner-authorized follow-up)

The GUI requests an optional coverage field in the same CLI snapshot response
before presenting a total pending count or unread badge. Older clients keep the
existing response shape unless they explicitly request the field. If the CLI
does not support the option, GUI retries the existing read with unverified
coverage. An unsupported, failed or invalid observation is not proof of an old
version or an empty inbox. GUI IPC marks the snapshot accordingly; it must show
the limitation and hide the total and badge until coverage is verified. Patch
and command requests remain available through the existing snapshot.

| CLI / broker | Expected behavior |
| --- | --- |
| Coverage-option-aware CLI / agent-aware broker | Agent coverage is verified in the snapshot; agent, patch and command inbox and mixed history are available. |
| Earlier agent-aware CLI (`a94301e`) / agent-aware broker | CLI returns agent data, but does not support the coverage option; the GUI conservatively warns that coverage is unverified. Mixed history remains available. |
| Older CLI / agent-aware broker | Probe is unverified; agent inbox may be omitted and mixed history can be unavailable. The GUI warns; separate patch or command history filters remain available. |
| Coverage-option-aware CLI / older broker | Coverage is unverified; the GUI warns and does not claim agent coverage. Existing patch and command operations retain their prior behavior. |
| Probe or broker failure | GUI does not infer a version from an error. An otherwise readable inbox is explicitly incomplete; invalid or unavailable history is not represented as empty. |

No separately fetched history pages are merged: the existing protocol has no
shared snapshot token for such a merge. This is a degraded, explicit legacy
fallback, not support for viewing agent tasks through an older CLI. Full mixed
history requires an agent-aware CLI and broker. Existing broker history
responses and old CLI behavior are unchanged, including for `a94301e` clients.

- **Approval policy (decided):** each agent turn requires explicit local approval. Unattended starts and remote/mobile approvals remain out of scope.
- **Desktop interoperability is a POC outcome, not an assumption:** record whether the user can discover and continue a completed externally created thread in the separate Codex Desktop app. This does **not** defer the required Windows C2C GUI integration.
- Windows-native execution, remotely triggered approval, mobile approval, interactive permission escalation, a scheduler, parallel C2C agent turns and automatic worktree creation are out of scope. The explicitly reviewed Windows GUI Approve/Reject flow **is** mandatory for MVP.

Implementation is authorized on the basis of the recorded S0 evidence and owner decisions. In the isolated WSL-agent POC, a completed external session appeared, opened and accepted a follow-up. An externally active session was locked as open in another app and showed no live progress; after the external writer exited, Retry showed its completed result. A new session was not immediately visible in an already-running test Desktop and appeared after restart. These are observed limitations, not a general live-handoff guarantee; see [the Windows/WSL follow-up](../verification/artifacts/change-019/windows-wsl-followup-2026-11-23.md). Local approval per C2C agent turn remains required.

When explicitly configured, `CODEX_SQLITE_HOME` is passed through to the agent's App Server. With the broker and isolated WSL Desktop using the same Codex and SQLite homes, a C2C-created completed session appeared after Desktop restart without a separate indexing probe. Automatic discovery in an already-running Desktop and direct navigation are not established; the owner deferred improvements to a follow-up. See [shared SQLite handoff evidence](../verification/artifacts/change-019/shared-sqlite-handoff-2026-11-24.md). On 2026-11-24, the owner accepted this observed Desktop handoff limitation for rollout. This decision does not authorize release, publication, or deployment.
