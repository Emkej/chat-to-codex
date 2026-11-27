# CHANGE-016 verification: filtered history and agent revision

## Scope and reproduction

`tests/history-route.test.ts` starts a loopback HTTP server, mounts the production `createInboxAdminRouter()` at `/admin/inbox`, and sends `GET /admin/inbox/history` requests through its real route handler. The test uses a real `AgentRequestService` and `AgentRequestStore`; patch and command history readers are test doubles. `AgentRequestStore.list()` counts agent rows returned to the service.

For patch and command requests, a test middleware queues exactly one `agentStore.revision++` after the route begins handling the request. It changes no agent record or patch/command data. This is a deterministic simulation of revision drift; the resulting status and JSON page were measured over HTTP on `127.0.0.1`, not inferred from a direct `historyPage()` call. Separate agent and mixed-history cases change a real agent row during service listing.

## Before the fix

Command: `pnpm exec vitest run tests/history-route.test.ts --reporter=verbose`

- Exit 1: 2 failed, 2 passed.
- `type=patch`: HTTP 503, `{ "error": "HISTORY_UNAVAILABLE", "message": "History observation failed or was incomplete." }`; agent rows read: 0.
- `type=command`: same HTTP 503 response; agent rows read: 0.
- Agent-only and mixed history returned the expected fail-closed 503 when the agent row changed; each read one agent row.

This confirms the filtered page was rejected solely because `historyWithAgents()` compared an unrelated agent revision, despite reading no agent rows.

## After the fix

The same command exits 0: all 4 route tests pass.

- `type=patch`: HTTP 200; schema version 1; one `applied` patch row (`wr_111111111111111111111111`); `has_more=false`; `next_cursor=null`; agent revision delta: 1; agent rows read: 0.
- `type=command`: HTTP 200; schema version 1; one `completed` command row (`cr_222222222222222222222222`); `has_more=false`; `next_cursor=null`; agent revision delta: 1; agent rows read: 0.
- Agent-only and mixed history still return HTTP 503 when a listed agent row changes; each reads one agent row before failing closed.

`historyWithAgents()` now snapshots and rechecks the agent revision only when the requested result includes agents. The patch/command history readers and their own revision checks remain unchanged.

## Final validation

- `pnpm exec vitest run tests/history.test.ts tests/history-route.test.ts tests/history-integration.test.ts tests/inbox.test.ts tests/broker.test.ts --reporter=verbose`: passed, 5 files / 67 tests.
- `pnpm typecheck`: passed.
- `git diff --check`: passed.
- pnpm printed a global-config warning that `globalShims` is unknown to the installed pnpm version and was ignored; checks completed successfully.
