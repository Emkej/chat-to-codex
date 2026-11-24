# CHANGE-019: Windows/WSL verification follow-up

Date: 2026-11-23 (Europe/Bratislava). This is partial evidence, not release approval.

## Scope and isolation

- Backend `main`: `a94301e`. GUI `9694e1e` is an ancestor of `main`; during this inspection GUI `main` advanced from `21a1749` to `f9a568f`, with concurrent unrelated dirty changes. The two previously uncommitted command-only tests are in `21a1749`. No GUI files were changed by this verification.
- Reused `work/change-019-s0/home`, `codex-home`, `broker-state` and detached fixture worktree. The isolated home and Codex home are owner-only (0700); auth file is 0600. `codex login status` with those explicit HOME and CODEX_HOME values reported logged in; credentials were neither printed nor copied. This confirms login status, not independent account identity or all history contents. The prior S0 record documents its synthetic-only setup.
- Existing live C2C Inbox uses the default Ubuntu installation. Its code selects `/usr/local/bin/c2c`, removes `WSLENV`, and uses a fixed global singleton. Redirecting that live app would touch the default installation; no such change or restart was attempted. A separate, clearly identified test build and its own Windows data/notification identity plus an explicitly isolated WSL CLI and broker are prerequisites for the requested GUI run.

## Checks performed

1. `pnpm exec vitest run tests/inbox-events.test.ts tests/watch.test.ts tests/inbox-batch.test.ts tests/agent-tools.test.ts tests/agent-service.test.ts`: 5 files passed, 40 tests passed, 1 skipped. These include simulated progress and watch contracts; they are not a Windows GUI or old-CLI integration test.
2. Ran the existing `work/change-019-s0/broker-smoke.ts` with explicit task-local HOME, CODEX_HOME, C2C_HOME and C2C_STATE_DIR. It selected `gpt-6-luna` / `low` and a synthetic prompt. Output: `unreviewed=409`, `approved_http=200`, `terminal=completed`; exit 0. The script calls local admin endpoints directly and does not exercise a human review, MCP transport, GUI, notification, or observed intermediate GUI progress. The broker closed on completion.
3. Previous broader checks and S0 limitations are recorded in [s0-preflight.md](s0-preflight.md); they have not all been rerun in this follow-up.

## Acceptance comparison

| Criteria | Evidence and remaining scope |
| --- | --- |
| A1 | Current broker smoke demonstrates rejection without review token and completion after token-bound local API approval. It does not prove human review in GUI; remaining cases rely on prior automated checks. |
| A2–A3, A5, A7–A8, A11 | Not fully revalidated in this follow-up. Prior implementation checks are in S0; consult their actual test coverage before claiming each criterion complete. |
| A4 | Selected agent-service and MCP tool tests passed; the real broker reached completed. Prompt limits, retention, MCP end-to-end timing and live GUI progress were not independently rechecked here. |
| A6 | Prior S0 records the actual sampled boundaries and accepted isolated auth-file read exposure; it explicitly leaves other escalation and network cases unverified. |
| A9 | **Not verified.** External thread discovery, open, continuation and live-thread behavior in Windows Desktop WSL mode remain a pre-release gate. |
| A10 | GUI review, approval, running and completion were observed; a later test obtained user confirmation of the visible completion notification. The coverage-warning GUI commit remains unintegrated; see the later entries below. |
| A12 | The real WSL + Windows GUI notification path has now been exercised with user-confirmed visual delivery. Other cases rely on the earlier focused checks; the final GUI integration and release gates remain open. |

## Remaining isolated GUI smoke

1. Coordinate with the owner of the concurrently changing GUI tree and choose an exact committed revision. Prepare a disposable build with a distinct app identifier, singleton, Windows app-data/notification identity, and fixed CLI path pointing only to a task-local wrapper. The wrapper must explicitly select the task-local C2C home/state and the intended backend revision. Verify all paths and installation identity before launch; do not replace `/usr/local/bin/c2c`, reuse the running Inbox, or switch the production broker. Establish how Windows will accept notifications for the test identity without modifying the production shortcut.
2. Start a task-local broker against the existing synthetic worktree and isolated Codex home. Create an agent proposal for that registered worktree, using `gpt-6-luna` and `low`, with a harmless synthetic prompt. Verify the process does not start before approval.
3. In the isolated GUI, select the proposal and check the entire immutable prompt, target, model, effort, sandbox and privilege warning. Approve explicitly in the detail; observe running/progress and then completed status and bounded result. Independently observe a Windows completion notification and verify it has no direct agent-approval action or sensitive content. Record timestamps, build/CLI revisions and pass/fail without tokens or transcripts.
4. Repeat with an isolated older CLI that rejects `watch --progress` but supports the prior identity watch; confirm the GUI reconnects with the older watch, retains patch/command operation and does not report agent completion support it cannot provide. Record the exact old CLI revision and behavior; do not alter the system CLI.
5. Stop only the test processes and remove only newly created disposable test-build data after verifying ownership. Retain sanitized evidence here. A GUI build and real test fixture have not yet been prepared by this follow-up.

## Manual Windows Codex Desktop WSL-agent release gate

Computer Use explicitly denies automation of the ChatGPT desktop app UI; the user must perform this check. Do not use a production profile or live user data. First establish an isolated Windows Desktop profile and WSL agent environment that are demonstrably mapped to the same synthetic Codex home used to create the external session. If the app cannot select such a profile/home through supported configuration, stop and record the setup as blocked; do not copy or synchronize session files or repoint Stable.

1. Create a completed external synthetic session in that isolated WSL environment with `gpt-6-luna` / `low`; record its native thread ID locally without recording credentials or transcript. Ensure the Desktop instance is in WSL-agent mode and identify the exact instance and profile.
2. In Desktop, look for that external session. Record whether it appears and how it was found. Open it and confirm it is the same synthetic thread, without exposing unrelated history.
3. Select Luna and Light/low before sending a harmless synthetic follow-up. Record whether the reply appears in the same session. Separately repeat discovery/open while an external synthetic turn is still running; do not infer live behavior from the completed case.
4. Record app/CLI versions, isolation mapping, each result and any error here. If visibility or resume fails, retain the native ID and accurate C2C result; the owner must decide separately whether the limitation blocks rollout. Never repair discovery using cross-OS home syncing or session-file hacks.

## Isolated Windows GUI run and compatibility investigation

Follow-up on 2026-11-23, Europe/Bratislava: built GUI commit `f9a568f` in a disposable copy, changing only its test identity, window title, singleton and fixed CLI path for isolation. A uniquely named Start-menu shortcut carried the test notification identity. The wrapper selected a dedicated C2C state directory and the existing synthetic Codex home; the production Inbox and system CLI were not redirected. The GUI connected to the verified test installation and displayed an empty baseline.

- A synthetic pending agent request appeared. Its selected detail showed the full prompt, isolated fixture target, `gpt-6-luna`, `low`, `workspace-write`, and the privilege warning. GUI approval required a separate confirmation. After confirmation the GUI displayed the tracked request as `running`, then the history detail as `completed` with the synthetic result. Native thread ID: `01a208e4-3cd4-74f0-afe1-55bda72e3555`; it belongs to the isolated test Codex home. No live Desktop discovery is implied.
- The task-specific Windows tracking file contained the agent delivery marker and an empty tracked list. In the inspected implementation the marker is saved only after Windows accepts notification submission. Actual on-screen display was not observed and remains unverified; Windows acceptance is not proof of display. Detailed progress categories were not observed in this brief turn.
- Real old CLI `20188f3` rejected `watch --progress` and accepted the older watch with a verified identity. The new GUI connected through that fallback. With the original `a94301e` broker and an agent history row, however, the GUI showed `History unavailable`: the old CLI returned `INBOX_INVALID_RESPONSE` for unfiltered history, while explicitly filtered patch history succeeded. An isolated patch request appeared after manual Refresh. Old CLI also lacks agent inbox support; absence of agent requests in its snapshot cannot establish that none are pending.
- A backend opt-in prototype made the old CLI history work, but an independent test showed that the already agent-aware `a94301e` CLI then silently omitted agent history. It must not be integrated as-is. In the isolated copy, its focused TypeScript check and 31 tests passed, but these did not make the compatibility regression acceptable.
- A separate GUI prototype merged patch and command pages and displayed a limited-history warning; a first-page Rust test and six history-controller tests passed, and the isolated GUI displayed the warning with the old CLI. Independent review found it unsafe to integrate: `INBOX_INVALID_RESPONSE` does not prove the CLI is old, and two independently read history pages can race and skip records across pagination. The old CLI's silent omission of pending agents also needs an explicit capability boundary. Neither prototype is an accepted fix.

Acceptance update: the GUI approval, running and completed portions of A10 were observed. A10/A12 remain open because visible completion notification was not verified and the old-CLI compatibility defect remains. A9 remains the separate manual Desktop release gate described above. No production code fix was integrated in this follow-up.

Cleanup: the isolated GUI and broker were stopped and the newly created WSL broker state, wrapper, source prototypes and synthetic patch directory removed. The pre-existing synthetic Codex home and worktree were preserved. Automatic policy review rejected the Windows command to remove the task-created shortcut and app-data directory; both were preserved, along with the GUI test build at `J:\projects\chat-to-codex-gui\work\change-019-isolated-smoke` because the shortcut targets it. The shortcut is `C:\Users\emkej\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\C2C CHANGE-019 Isolated Smoke.lnk`, and the isolated data directory is `C:\Users\emkej\AppData\Roaming\dev.chat-to-codex.change019smoke`. The rejection did not provide a more specific reason.

## User-observed completion notification

On 2026-11-23, a fresh isolated broker installation and the retained task-local
Windows GUI build were used with the existing synthetic Codex home and worktree.
The broker and GUI began with an empty inbox. The user reviewed and approved a
synthetic request, explicitly reporting `gpt-6-luna`, `low` and `completed`.
The broker and GUI also reported completion for the same request. The retained
test GUI's agent-delivery marker was written for that request, and the user
independently confirmed seeing the Windows notification “C2C agent — An agent
task completed.” The request resolved at 19:59:01 UTC (20:59:01 Bratislava).
Its native thread ID is `01a209fd-817b-7590-83c1-b48e2f416e11` in the isolated
Codex home; this ID alone does not establish Desktop discovery.

This is user-attested visible delivery of one completion notification; it does
not establish delivery under other Windows notification settings, verify a
failure notification, or prove the final coverage-warning GUI commit is
integrated. The Desktop WSL-agent interoperability gate remains unverified.

## GUI integration after worktree audit

On 2026-11-23 the GUI main checkout was audited before integration. WSL Git
reported tracked modifications caused by executable-mode and line-ending
differences; Windows Git with its effective configuration reported no tracked
or staged content changes. The icon binary matched the index. Untracked icons
and nested build output had no path overlap with the CHANGE-019 commit and were
preserved. Their ownership and intended retention were not determined.

Using Windows Git in the existing main checkout, `cca1ddc416743e53b219f743925310f3287e4b28`
was integrated by fast-forward. `verify_task_delivery.py` reported delivered by
ancestry. On the resulting main checkout, `npm test` passed 31 files / 325 tests,
`tsc --noEmit` passed, and `cargo test --release` passed 41 tests using the
task-owned target directory. A baseline fingerprint comparison of 1,224
non-overlapping tracked and untracked files matched after integration.

This supersedes earlier statements that GUI integration is pending. Runtime
activation, the Desktop WSL-agent gate and a failure notification remain
unverified; the GUI and broker were not deployed or restarted by this step.

## Isolated Desktop external-session test

On 2026-11-23 an isolated Windows Desktop process used the task-local WSL
Codex home and `sqlite` directory, confirmed from its app-server process
environment. The existing authenticated test home was reused. A synthetic
external thread completed with `gpt-6-luna` and `low`; its ID is
`01a20a0f-869f-7c90-a15d-fec84c5fc449`. The Desktop runtime's embedded version
was `26.1111.21308`; Windows test data was separate from Stable.

The user confirmed that the external thread appeared in Desktop and opened
it. Continuing it failed at submission with `unknown turn environment id
cw-browser-windows`; no continuation turn was completed. Thus A9 discovery
and open were observed, while continuation and live-thread behavior remain
unverified. The task-local configuration contains the same identifier as a
`node_repl` MCP environment setting, but causation has not been established.

### Test harness correction

The isolated launch used a Browser-patched Desktop runtime without enabling
the launcher's Browser environment setup. The test WSL home had no
`environments.toml`, although that runtime routes turns through the
`cw-browser-windows` environment. An isolated `environment/info` check returned
error `-32600` before the correction. The task-local launcher was adjusted to
use the matching experimental Browser profile and its existing environment
setup; `environment/info` then reported the environment available. The
isolated Desktop was restarted, and its new WSL app-server's Codex home and
SQLite home were checked against the test paths. Stable was not restarted.
After this correction the user reopened the same external session and
confirmed that a follow-up turn completed and returned a response in Desktop,
using the requested `gpt-6-luna` / `low` test settings. This supersedes the
earlier failed continuation: A9 discovery, open and continuation passed for
this completed synthetic external thread in the isolated WSL setup. Behavior
while an external turn is still running was not tested and remains a separate
unverified observation. This does not establish release readiness as a whole.

### Live external turn: initial observation

On 2026-11-23 a second synthetic external thread was started in the same
isolated WSL home with `gpt-6-luna` / `low`; a benign waiting command was
observed running. The user reported that the new thread was not visible in
the test Desktop list. A separate isolated app-server's `thread/list` did
include that thread while the originating app-server remained running; that
server reported `notLoaded`, which does not establish the Desktop's state.
The user could not find a refresh control in the test UI. The external turn
subsequently completed according to its originating app-server. Discovery,
opening and live progress for this running thread are not confirmed; the user
confirmed it was still not visible after completion. The recorded turn
duration was 124,968 ms. The isolated test Desktop was then restarted to check
whether startup discovers the now-completed thread. The user reported seeing
two new sessions after the restart, matching the number of synthetic live-test
attempts, but their exact identity had not yet been checked. A further test
starting Desktop while an external turn is running is needed to determine
whether a discovered live session can be opened and show progress.

The user subsequently confirmed that one newly visible session contained the
completed synthetic wait test. Another external synthetic thread
`01a20a22-acd8-7682-90bf-35eff3adcd04` was then started with Luna/low while
the isolated Desktop was closed. After the waiting command was observed
running, the isolated Desktop was started; the user's live observation is
recorded in the user-provided screenshot. The thread appeared in Recents and
opened to show the synthetic request, but Desktop displayed `This is open in
another app` with `Retry` and `Fork chat`; no live execution progress was
visible in that screenshot. The originating app-server subsequently reported
the turn completed and exited. The user was asked to retry opening after the
writer exited and confirmed that `Retry` removed the lock message and showed
the completed answer. The repo-owned Stable target was not restarted. This is
one observed behavior for the isolated runtime, not proof that all Desktop
builds or other live-thread scenarios behave identically.
