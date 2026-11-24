# CHANGE-019: C2C-created session in isolated Desktop

Date: 2026-11-24, Europe/Bratislava. This is an in-progress verification, not
release approval. The completed final-pair GUI smoke request
`ar_a35e81c2c51b17a2ea5e6ab8` maps to native thread
`01a20c8a-e060-7471-aa05-822f42badb12` in the task-local Codex home. Its model
and effort were `gpt-6-luna` / `low`, and its workspace was the synthetic
`work/change-019-s0/worktree`.

The isolated Desktop used the same task-local `CODEX_HOME` but a dedicated
`CODEX_SQLITE_HOME` beneath it. The existing task-local account remained
authenticated; no new sign-in or production profile was used. A process
environment check confirmed both paths. The user reported that the C2C-created
thread was not visible on the first Desktop startup. At that point, read-only
queries found it in the C2C home state database and not in the Desktop SQLite
state database.

Two normal App Server `thread/list` queries, without model turns or transcript
output, returned that same thread in both configurations, with no next page.
Following the Desktop-configured list query, a read-only check found the thread
in the Desktop database as well. The list call therefore changed the observed
index state; this was normal App Server behavior, not a file copy or manual
SQLite modification. Its exact internal cause and whether this would occur in
an already-running Desktop instance are not established. The test Desktop was
restarted after the query, and the user confirmed that the C2C-created thread
was then visible. The user opened it and confirmed that a follow-up completed
in the same Desktop session. A separate read of the task-local native session
metadata found two completed turns; the latest completion matched the latest
turn context, which selected `gpt-6-luna` / `low`. This verifies the handoff
after the explicit `thread/list` query and Desktop restart. Automatic discovery
without those steps remains unverified and was not observed on the first try.

The first test Desktop startup log included repeated Local Work executor
authentication failures, Windows package identity/updater warnings, WSL
migration/global state warnings, renderer/MCP sandbox warnings, a
MaxListenersExceededWarning and remote connection failures. The task-only
launcher was aligned with the existing Preview launch setting that disables
the optional Local Work executor; no Local Work executor error appeared on the
next startup. On the retry, the Windows updater reported missing package
identity; Desktop global-state and WSL migration messages reported that the
app-server was unavailable at those moments; the pet hotkey could not be
registered. Renderer/CSP warnings, MaxListenersExceededWarning and remote
connection failure records also remained. These diagnostics were not resolved,
and their relation to session discovery was not established. Raw diagnostic
logs are task-local scratch, not retained evidence.
