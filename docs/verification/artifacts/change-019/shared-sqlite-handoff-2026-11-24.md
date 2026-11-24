# CHANGE-019: SQLite home pass-through

Date: 2026-11-24, Europe/Bratislava. This is in-progress verification; no
release or local integration is implied. The implementation candidate is an
isolated source export of backend `8e3a4ea`, with one added environment key in
`AppServer.launch` and a focused transport test. The authenticated Codex home
and synthetic worktree are the existing task-local fixtures.

The new test runs a synthetic local executable as `codex`. Before the patch,
the configured SQLite home was missing from its environment while the two
synthetic secret variables were absent; the test failed as expected. After the
patch, configured and unset SQLite cases both passed, and the synthetic admin
token and API key remained absent. Focused transport/service tests passed
24/24; TypeScript typecheck passed. No real model was used in these checks.

For the real handoff check, an isolated Desktop WSL app-server was started
first with the same task-local `CODEX_HOME` and SQLite home intended for the
C2C broker. The isolated broker then created one pending request with
`gpt-6-luna` / `low`; its CLI verified complete agent coverage. The user
confirmed local approval but did not see the new session in the already-open
Desktop. The agent's actual app-server process was observed using the same
SQLite home, the request reached `completed`, and its native thread
`01a20cbb-2192-7471-be1e-8b0b3ac8a69a` was present in the Desktop SQLite
index. Matching the index alone did not immediately update the already-open
Desktop list in this observation, and the user confirmed that switching chats
did not make it appear. No Desktop restart was used for that result. The
isolated Desktop was subsequently restarted without an additional manual
`thread/list` probe. The user confirmed that the session was visible after the
restart, opened it, and saw the completed answer. An independent state read
confirmed the C2C request was `completed` and its thread was in the shared
SQLite index. Thus this run supports discovery after a Desktop restart without
the extra indexing probe; it does not establish automatic or immediate refresh
in an already-running Desktop.

The pass-through is a candidate in the task-local source export, not a commit
or an integrated fix. Both broker and Desktop must be configured with the same
explicit `CODEX_HOME` and `CODEX_SQLITE_HOME`; the patch does not select or
infer a profile for the user. No claim is made that this setting refreshes the
Desktop interface or resolves the live-thread writer lock.

An independent review found no actionable correctness or security issue in the
two-file transport change; the reviewer did not run tests. The existing
task-only GUI CLI wrapper was restored byte-for-byte, both test windows and
the broker were stopped, and no task app-server remained. Disposable test
state and raw startup logs were removed. The candidate source export remains
for review and possible integration.

Both Desktop startup logs also contained unresolved diagnostics: missing
Windows package identity, app-server unavailable during global-state/WSL
migration, event-listener and renderer/MCP sandbox warnings, remote connection
errors, an unavailable pet hotkey, and GitHub CLI startup/check failures. The
test worktree shell-environment and Git-guidance checks reported that their Git
working directory was not an absolute POSIX path for the selected host. Their
relationship to session discovery was not established; the user could open
the completed thread after restarting the isolated Desktop. The Local Work
executor authentication error previously observed was absent in both launches.

## Potential direct navigation

Read-only inspection of the tested `26.1111.21308` derived runtime's embedded
`app.asar` found a parser and link generation for `codex://threads/<threadId>`,
including an optional `hostId`. This is implementation evidence for that
runtime, not proof of a supported stable public contract or successful
cross-application handoff. Read-only queries of the conventional HKCU and HKCR
`codex` protocol command keys found neither key; this alone does not establish
all Windows protocol-association behavior. No deep link was activated. In
particular, routing to the correct isolated WSL Desktop profile, opening a
C2C-created session absent from the current sidebar, and live-thread behavior
remain unverified. Do not route an experiment through the user's default or
Stable profile.

For a first cold-start check, a task-local PowerShell launcher was prepared for
the existing isolated WSL/Windows profile and the completed synthetic C2C thread
`01a20cbb-2192-7471-be1e-8b0b3ac8a69a`. It starts the exact test projection
with the deep link as an argument, without changing Windows protocol
registration. It refuses to run while that test projection is already active,
to avoid concurrent use of the profile. A validation-only run confirmed the
profile mapping and matching executable hashes; it did not start Desktop.
An initial validation failed because a PowerShell variable collided with the
read-only HOME variable; renaming the task-specific variable fixed the check.
The user was asked to run the launcher manually and observe the result. This
cold-start check does not establish delivery to an already-running Desktop.

The user ran the launcher and supplied a screenshot of the isolated Desktop:
it showed the home screen, with the target synthetic thread in the sidebar,
but did not show the target conversation as opened. Process inspection
confirmed that the isolated main process received the exact synthetic
`codex://threads/...` argument and used the test profile; the WSL app-server
used the expected task-local Codex and SQLite homes. The screenshot's composer
defaulted to another model, but no model turn was submitted in this test.
The user confirmed that the home page remained visible after a delay. This
result does not prove that the URI is unsupported or that already-running-instance
delivery will fail. Static inspection also found a Windows `--single-argument`
form. After validation of the same isolated fixture, the user ran that separate
cold-launch variant and again observed the home page. Neither attempt proved
direct navigation, and neither tested delivery to an already-running instance.
