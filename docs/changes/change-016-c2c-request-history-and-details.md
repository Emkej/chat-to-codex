# CHANGE-016: 30-Day Request History and Read-Only Details

- **Status:** Implementation authorized — in progress
- **Date:** 2026-11-22
- **Project:** `chat-to-codex` broker/CLI and separate `chat-to-codex-gui` Windows desktop
- **Related:** CHANGE-014 desktop inbox/watch, CHANGE-015 mobile Web Manager, SPEC-002 patch writes, SPEC-004 command execution
- **Decision:** Keep Inbox above History on one screen; preserve accessible details and captured output for 30 days.

## 1. Problem and desired outcome

The desktop shows pending requests only. A request disappears from its normal list once approved, rejected, expired or executed, leaving no convenient way to inspect what happened.

**Goal:** Keep an actionable Inbox at the top of the existing left list and a read-only History immediately below it. Clicking either section opens the existing right detail panel. History includes accurate lifecycle outcomes, the original patch diff if available, and retained command output. No tabs, separate window or new workflow.

This CHANGE explicitly supersedes CHANGE-014's former exclusion of desktop terminal-history browsing. CHANGE-015's private mobile scope is not extended.

## 2. Verified baseline (2026-11-22)

- C2C `main` was inspected at `ce5d524` with unrelated dirty files; Windows GUI `main` at `97ea3a9` was also dirty. Preserve all existing changes.
- CHANGE-014's `c2c inbox --json` returns an exact pending count plus up to 100 combined patch/command entries; `--id` returns detail. The GUI currently displays only pending rows and uses one SSE watch for broker invalidations.
- Patch terminal receipts are retained for **7 days**, but `terminalRecord()` discards the patch body and the store validator forbids patch bodies in terminal records.
- Command records persist exact argv/cwd/reason, status/timestamps, exit/signal, and **up to 256 KiB of the newest stdout and stderr separately**, plus truncation/incomplete flags. The command service exposes terminal results for **60 minutes**. Existing desktop inbox detail does not expose result output.
- SPEC-002 specifies seven-day patch terminal receipts without remote body disclosure. SPEC-004 defines a 60-minute command-result read-availability window for existing clients, distinct from physical deletion, and a smaller max remote-output projection. Those public boundaries must not be widened by accident.

## 3. Scope and exclusions

**In scope:** 30-day local request history for patch and command; running-command entries; compact historical rows under Pending; filters and bounded "Show more"; click-through read-only detail; full retained patch diff, command argv/result/stdout/stderr; **Copy context for agent**, **Failures filter**, **resizable list/detail divider**, **keyboard navigation** and **find within selected command output**; existing watch integration; owner-only 30-day retention and cleanup; targeted tests and canonical docs.

**Out of scope:** New database, history index, scheduler or event bus; Windows log persistence; capture beyond the current 256 KiB per stream; artificial combined/chronological stdout-stderr logs; command re-run; bulk actions; **global history search/export** (finding text within a loaded command output is in scope); general UI redesign; new notification types; mobile history; extended public MCP access to command output or patch bodies.

## 4. Desktop UX

**Approved visual direction:** Implement the single **Compact** layout using the **Familiar** dark colors and green accent shown in the [interactive HTML reference](../html/c2c-history-variants.html). The HTML is stored **in this repository alongside CHANGE-016** as the canonical visual guide for the separate Windows GUI agent. It contains example data and interactions, not a production implementation or the authoritative behavioral contract; this CHANGE remains authoritative. Do not ship a variant switcher or Timeline.

1. **Inbox** is first, actionable and retains the current pending count, tray badge and alerts. **History** is directly beneath it in the same scrollable left list. The selected detail continues to occupy the existing right panel.
2. Show compact "No pending requests" above History when Inbox is empty; do not replace the entire page with an empty state. Distinguish "No recent activity" from history loading, offline, incomplete and error states.
3. Existing **Workspace** and **Type** filters apply to both sections. History must be filtered server-side before pagination so ten visible items represent ten matching records, not ten arbitrarily selected unfiltered ones.
4. Initially show **10 history records**, newest first, with **Show more** for older ones. Include kind, concise summary, workspace/worktree, status and activity time. Sort by latest authoritative transition (`resolved_at`, `started_at` for running, or projected original expiry), then by stable request ID.
5. **Running** commands appear in History after approval; their final status updates via the existing watch. Rejected, applied, completed, failed, stale, interrupted and expired remain distinct. Terminal history rows have **no Approve/Reject** controls. Preserve selected ID when it moves between sections.
6. For patches, reuse the existing file list and diff viewer. Offer retained full diff only on selection, within the existing cap; show **Diff not retained** for pre-change terminal records, missing original bodies or relevant host-confirmed failures.
7. For commands, show exact indexed `argv` (never a fabricated shell string), cwd, reason, created/started/resolved times, elapsed time only when derivable, status, exit code and signal. Render **separate stdout and stderr** panes, selectable/copyable, plus copy ID/argv actions.
8. Display **retained-stream truncation**, **response truncation**, and **output_incomplete** independently. If a stream exceeds 256 KiB, only its retained tail exists: do not call it a complete log. Do not imply chronological interleaving between stdout and stderr. A `completed` command with nonzero exit code is not labeled "Success".
9. Render diffs, commands and output as untrusted escaped plain text. No HTML/ANSI interpretation, clickable untrusted paths or hidden control/bidi characters. Unknown action outcomes continue same-ID reconciliation with repeat actions disabled.
10. **Copy context for agent:** a single button in the selected detail copies a plain-text diagnostic summary with ID, type, workspace/worktree, status, relevant timestamps and exact command argv/cwd/exit/signal or patch file summary. For commands, include labeled **bounded tail excerpts** of available stdout and stderr (up to 8 KiB each), indicating any truncation or incomplete capture; do not silently copy hundreds of KiB. Keep separate existing **Copy output** controls for the full retained streams and **Copy diff** for the selected original patch. Copy only on explicit click; never send context to an external service.
11. **Failures filter:** an optional History-only filter for patch `failed`/`stale`, command `failed`/`interrupted`, and command `completed` with a **nonzero exit code**; do not classify rejected/expired requests or `completed` with unknown exit code as failures. Apply it at the broker **before pagination**, combining it with Workspace/Type filters; preserve accurate no-match/partial-result states.
12. **Resizable divider:** drag the existing list/detail divider to allocate more width to the diff or command output. Use a minimum usable width for both panes and keyboard-operable resizing; keep the width in client memory for the session only, without a settings service or persistence requirement.
13. **Keyboard navigation:** when the request list is focused, `ArrowUp`/`ArrowDown` moves focus and `Enter` opens a request. Preserve standard `Tab` navigation, visible focus indicators and scroll-into-view. Do not hijack typing in inputs, standard copy shortcuts or application-wide keys; History remains read-only.
14. **Find in output:** simple case-insensitive literal text search in the **already loaded** stdout/stderr of the selected command, with match count and next/previous navigation; no regex, filesystem search, 30-day search endpoint or additional backend reads. Clearly distinguish "no match" from output not retained/truncated.

## 5. Broker and local read contract

**Single source of truth:** Existing broker services/stores own requests, status and retention; WSL CLI is a local observational adapter; Tauri Rust uses only fixed/validated arguments; React is presentation.

- Add a bounded local-admin-only **history list read**, combining both existing stores. Return only request ID/kind/target, summary, status, timestamps and **optional command exit code** (needed to filter nonzero exits), never patch bodies, argv arrays or stdout/stderr. Support validated kind/workspace filters, a small page limit and deterministic cursor/"has more" behavior. Use asynchronous per-record traversal and a derived owner-only metadata index; the in-memory metadata cache scales with the number of records, while returned pages remain bounded. See [the history index decision](../adr/request-history-index.md). Apply one deadline/cancellation budget, with explicit failure for incomplete scans. **Do not hold the patch lifecycle/mutation mutex for the whole history scan**: unlike the existing `WriteRequestService.readObserved()` path, history must not delay approval behind 30 days of reads. Handle concurrent atomic record updates/removals as an observational race (retry a new read or report unavailable), never by blocking writes or returning fabricated complete results.
- Extend the existing installation-verified `c2c inbox` CLI (for example, `--history --json` with filter/page arguments), using the **already-running** broker. Preserve existing pending snapshot and exact-ID behavior; version any new response shape. Add selected historical patch detail with an explicit diff option, and selected command detail with explicit **output** opt-in. Do not send output in summaries or watch messages.
- Local command-output detail must expose the full **retained** tail for each stream, including capture/response truncation and incomplete indicators, not silently apply the 8/64 KiB MCP projection. **Reuse the existing `localCommandReceipt()` output projection and `OutputTail` capture behavior**; the new privileged history read needs only an independent availability check, not a second output formatter or logging pipeline. Keep existing bounded body sizes, read deadlines and malformed-response checks.
- Extend the Windows native IPC with only fixed history/detail arguments and strict schema/size validation. Do not forward the WSL admin token, arbitrary commands or local credential material to the renderer.
- **Reuse the one existing SSE watch.** Load history when the window becomes visible, after relevant changed signals/actions while visible and on manual refresh; coalesce reads and reset/deduplicate pagination when records change. Do not scan 30-day history continually while the window is hidden to tray or add a second polling loop.
- Preserve public contract boundaries: SPEC-004's MCP `get_command_request` **60-minute availability remains unchanged**, although an explicitly privileged *local-only* history accessor can read 30-day records. Remote patch receipts still **never include raw patches**. CHANGE-015's Web Manager remains pending-focused and gains no history/output endpoint in this CHANGE.

## 6. Thirty-day retention and lifecycle

- **Pending approval TTL stays 60 minutes** for both kinds. A **running** command is never removed by terminal-history retention.
- Terminal local-history eligibility lasts **30 days from `resolved_at`**. Project expired-but-not-yet-persisted requests with their original `expires_at` as resolution time; a late read/prune cannot restart that window. **Fix the existing patch expiry persistence in `WriteRequestService.expireAndPruneLocked()` to write `resolvedAt = expiresAt` instead of the time of cleanup**, matching the command service. At the cutoff, both list and selected history detail report unavailable.
- **Patch:** retain the original, already-bounded patch body alongside its terminal receipt when present. Adjust terminal record validation and lifecycle transition; continue stripping the body from ordinary receipts, history lists, notifications and public MCP. Do not generate a new diff from the current repository (it may have changed).
- **Command:** keep existing bounded result and separate stdout/stderr tails in its owner-only JSON record for 30 days. Do not alter command capture, execution, timeout, approval or the existing public 60-minute result window.
- Physically prune aged terminal files through **existing broker startup and mutation cleanup**. Read-only history browsing never mutates files. Eligibility is exact at 30 days, but physical deletion remains **lazy**, including when the broker is idle or stopped; document this without claiming a deletion deadline.
- Already-deleted requests, stripped historical patch bodies and truncated stream prefixes are **not recoverable**. Keep old terminal records without patch body valid, and show explicit unavailable content.
- Amend SPEC-002's 7-day terminal receipt-retention policy to 30 days as an explicit contract change; leave its remote no-body rule intact. Keep SPEC-004's public result window unchanged, while documenting the separate local history eligibility.

## 7. Security and performance

Retained patches and command logs may contain secrets. Keep current owner-only WSL storage and loopback/admin-token boundaries; do not cache or log raw bodies in Windows, public MCP, private mobile Web Manager, watch events or notifications. Treat selected output as untrusted text, including control and bidi sequences.

A 30-day collection makes full scans potentially heavier. Use incremental file visits, bounded response/page sizes and visible-window/on-demand history refresh. Exercise near-cap records and large history in focused tests before adding indexing or caches. If history fails or times out, **report that section unavailable without breaking the pending inbox**. Never convert an incomplete read into zero records.

## 8. Implementation slices

1. **S1 — Broker — Completed:** 30-day storage/visibility, terminal patch-body preservation with legacy compatibility, local-only history list/detail and output projection, no public MCP expansion. [Verification](../verification/artifacts/change-016/s1-validation.md).
2. **S2 — CLI and native bridge — Completed:** installation-verified bounded history/detail reads, new fixed IPC operations, explicit output/diff opt-ins, no broker auto-start. [Verification](../verification/artifacts/change-016/s2-validation.md).
3. **S3 — Windows UX — Completed:** the accepted Compact/Familiar-color layout with one Inbox + History list, shared filters plus Failures, Show more, selection, read-only patch/command detail, Copy context for agent, full-output/diff copy, resizable divider, focused-list keyboard navigation, in-output find/truncation and watch-triggered refresh. [Verification](../verification/artifacts/change-016/s3-validation.md).
4. **S4a — Patch startup and maintenance repair — Completed:** initialize lazy cleanup at broker startup and avoid materializing retained patch bodies during cleanup and ordinary receipt listing. [Verification](../verification/artifacts/change-016/s4a-validation.md).
5. **S4 — Docs and smoke — Completed:** align the canonical documentation and verify the installed Windows/WSL patch workflow. [Verification](../verification/artifacts/change-016/s4-validation.md).

**2026-11-27 filtered-history follow-up:** Patch- and command-only history no longer depends on agent revisions when no agent rows are selected; agent-only and mixed history retain revision validation. [Verification](../verification/artifacts/change-016/agent-history-filter-revision.md).

Implementation and local commits on `main` are authorized. Installation, deployment, and pushing require separate authorization.

## 9. Acceptance criteria

| ID | Verification |
| --- | --- |
| A1 | Inbox and History are visible concurrently; empty Inbox preserves History; the current filters apply correctly to both; first 10 + Show more page through matching history without duplicate IDs. |
| A2 | Pending-to-running/terminal transitions occur via authoritative broker updates and the one watch; running is never mislabeled completed; unknown outcomes do not enable unsafe retries. |
| A3 | Historical patch detail returns saved full diff within the existing cap without changing stored files; old receipts missing diff remain valid and are labeled unavailable. |
| A4 | Historical command detail shows exact argv/cwd/reason/status, derived timing, exit/signal and the full *retained* stdout/stderr tails with correct truncation and incomplete flags; a nonzero completed exit is not labeled success; no re-execution. |
| A5 | Pending TTL remains 60 minutes; 30-day local-history eligibility is correct just before and at cutoff for both request kinds, including projected expiry. A patch expired long before cleanup persists `resolvedAt = expiresAt` (not cleanup time); running commands are retained and reads have no cleanup side effects. |
| A6 | For the **same command record**, after the 60-minute cutoff public MCP still returns unavailable while the local history detail can read the retained output until day 30; both share the existing output projection rules without widening public response limits. Remote patch receipts remain body-free; private mobile routes do not gain history. |
| A7 | History scans with many near-cap retained records remain bounded, cancellable and nonblocking; exercise concurrent patch approval/record mutation during a deliberately slow history scan to verify it does not hold the patch lifecycle mutex or block approval. Concurrent scan races, overflow, timeout, malformed and foreign-installation responses fail closed without erasing pending data. |
| A8 | Malicious ANSI/HTML/control/bidi output is rendered safely; no admin token or historical output appears in tray notifications, SSE events, untrusted HTML or Windows persistent files. |
| A9 | Only Compact with Familiar colors is shipped. Copy context includes exact identification, outcome and bounded/labeled output excerpts when available; full retained output/diff can still be copied separately without executing or exporting data automatically. |
| A10 | Failures works across the **entire filtered history before pagination**, including completed commands with nonzero exit; divider stays usable at minimum window size and via keyboard; focused-list arrow/Enter navigation does not steal input keys; in-output find operates only on loaded retained text and accurately indicates no match versus truncated/unavailable output. |

Use existing targeted store, inbox/CLI, Tauri IPC and React tests, supplemented by an installed Windows/WSL smoke. No new test harness or recurring job is required.

## 10. Documentation, rollback and boundaries

Update `docs/specs/spec-002-approved-local-patch-writes.md`, `docs/specs/spec-004-approved-local-command-execution.md` (only to distinguish local history from unchanged public access), existing architecture/security/README and desktop README. CHANGE-014's terminal-history non-goal is superseded only for this desktop feature. CHANGE-015 remains unchanged in functional scope.

A GUI rollback may hide History while leaving request approval intact. A broker rollback needs an explicit compatibility review: newly retained terminal patch bodies must not be silently corrupted or unexpectedly deleted. Never rewrite old records merely to add fields; retain compatibility with missing patch bodies and preserve unrelated local changes.
