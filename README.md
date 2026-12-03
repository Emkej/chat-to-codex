# Chat to Codex (C2C)

**English** | [Bahasa Indonesia](README.id.md) | [简体中文](README.zh-CN.md)

Bring your AI chat sessions to Codex. Claude Web, ChatGPT, or any chat that speaks remote MCP plans, reasons, and reviews — Codex executes, connected through a secure, read-only MCP bridge.

**No Claude API key. No reverse proxy.** Claude connects to an OAuth-protected remote MCP endpoint and reads only the workspace data it needs.

- **One connector, many projects.** Connect Claude once. Adding, switching, or closing projects requires no new connector, OAuth flow, or pairing.
- **Read-only by construction.** Claude gets no write, shell, commit, or execution tools. Codex remains the sole executor and mutator.
- **Workspace-isolated.** Projects are registered locally. Claude sees opaque workspace IDs, not arbitrary filesystem roots, and every file operation is confined to the granted workspace.
- **Local-first.** Your source code stays on your machine and is exposed only through explicit, read-only MCP requests.

Based on [codex-with-chatgpt](https://github.com/XiaoDuoYa/codex-with-chatgpt).

## Multiple chat brains

One installation serves several AI chats at once. Connect Claude Web,
ChatGPT (Plus — Developer mode → Connectors → Create → paste the `/mcp`
URL → OAuth → pairing code), or both: each holds its own token against
the installation and reads the same registered workspaces. None of them
can write, execute, or commit — Codex stays the only hands.

## How it works

```text
Claude Web (plan · reason · review)
    │
    │  OAuth once · one connector
    ▼
C2C Broker ─────── stable /mcp endpoint
    │
    │  opaque workspace capabilities
    │
    ├── Project A   ◄── Codex session
    ├── Project B   ◄── Codex session
    └── Project C
              ▲
              │  edit · shell · git · tests
              │
        Codex (execute · repair)
```

Claude inspects code, diffs, git state, and recorded test results through the broker, then gives Codex a plan. Codex is the only component that changes anything.

Every Claude-facing capability is read-only. Workspaces are registered locally by Codex/C2C and addressed through opaque IDs. Filesystem paths are canonicalized and confined to the granted workspace, while sensitive files such as `.env`, private keys, and credentials are denied.

## Quick start

Requirements: Node.js ≥ 20, `git`, `cloudflared`, and Claude Web with custom connector support. Worktree-aware access additionally requires a Git runtime that supports `git worktree list --porcelain -z`; older runtimes fail closed for derived-worktree discovery.

```bash
git clone https://github.com/willio/chat-to-codex.git
cd chat-to-codex
pnpm install
pnpm build
node bin/c2c.js install   # systemwide install: ~/.c2c (app + state + launcher)
```

Install the Codex skill:

```bash
mkdir -p ~/.codex/skills/chat-to-codex
cp skill/SKILL.md ~/.codex/skills/chat-to-codex/
```

### Connect Claude — once

From your first project:

```bash
cd ~/Projects/your-project
c2c setup --mode quick
```

On first run, choose how the public endpoint is exposed:

- `c2c setup --mode quick` — temporary Quick Tunnel (no account)
- `c2c setup --mode named --zone example.com` — stable hostname (Cloudflare)

C2C starts the broker and gives you the MCP endpoint and a one-time pairing code when authorization is still needed.

In Claude Web:

**Customize → Connectors → Add custom connector**

Paste the `/mcp` URL, complete OAuth, and enter the pairing code.

Pairing codes expire after approximately five minutes. If necessary, generate another while the authorization page is open:

```bash
c2c pair
```

That's the only Claude-side setup.

### Connect ChatGPT — optional second brain

ChatGPT Plus shares the same broker: both brains read the same registered
workspaces, each with its own token. (Free ChatGPT has no custom connectors.)

Manage connectors on **chatgpt.com in a browser** — the macOS app hides the
settings.

1. Enable Developer mode: **Settings → Connectors** → scroll to **Advanced
   settings** → toggle **Developer mode (beta)**.
2. On the **Plugins** page, the **+** button opens the **New Plugin** dialog:
   - **Name**: `Chat to Codex`
   - **Connection**: keep **Server URL** selected and enter the same `/mcp`
     URL from setup (Streamable HTTP — no `/sse` suffix needed)
   - **Authentication**: **OAuth** — leave the *Advanced OAuth settings*
     client ID **empty**; ChatGPT registers itself dynamically
   - Tick the risk acknowledgment → **Create**
3. ChatGPT shows **Authenticate** → the C2C authorization page opens → run
   `c2c broker pair` and enter the fresh code.
4. **Keep the ChatGPT tab in the foreground** until it finishes connecting —
   backgrounded tabs throttle the token exchange and the connection stalls.
5. Enable the connector via the **+** menu and ask ChatGPT to call
   `list_workspaces`.

For ChatGPT-specific connector lifecycle, repository-read scope upgrades,
tool-discovery recovery, branch inspection, and `INSUFFICIENT_SCOPE`
troubleshooting, see [docs/chatgpt.md](docs/chatgpt.md).

### Add another project

```bash
cd ~/Projects/another-project
codex
```

The Codex skill registers the workspace with the existing C2C installation. No new Claude connector, OAuth authorization, or pairing is required.

For a permanent connector URL, use a named Cloudflare tunnel:

```bash
c2c broker tunnel choose --mode named --zone <domain>
```

A stable endpoint is recommended for the single connector you keep in Claude. Quick Tunnels remain useful for development and temporary testing.

Advanced: failover profiles. `--profile <name>` runs an isolated installation (own state, identity, connector) under `~/.c2c/profiles/<name>/` — e.g. a second Claude account on `c2c --profile backup broker start --tunnel`.

## The loop

```text
INIT → PLAN → EXECUTED → REVIEW → DONE
```

Claude retrieves the context it needs through MCP rather than requiring files and diffs to be pasted into the conversation.

Codex executes the plan and records the result:

```bash
c2c record --task <id> --iteration <n> --tests "27 passed"
```

Claude can then independently inspect the resulting diff, git state, and recorded outcome before concluding the task.

### MCP tools

The broker read surface includes:

```text
list_workspaces
list_worktrees
workspace_info
list_directory
read_file
search_workspace
git_status
git_diff
list_branches
git_browse
git_search
git_compare
test_status
execution_summary
```

`list_worktrees` reports checked-out linked worktrees. It is not a repository
branch inventory.

`list_branches`, `git_browse`, `git_search`, and `git_compare` operate on exact
committed local or remote-tracking branch refs and require
`git.repository.read`.

`test_status` and `execution_summary` only read results previously recorded by Codex. They cannot run commands or tests.

## Security model

**No mutation surface.** The MCP server exposes no file-write, shell, execution, commit, or other mutation tools. Codex retains exclusive execution authority.

**Installation-level authorization.** Claude authorizes one C2C installation rather than individual projects. OAuth uses Dynamic Client Registration, PKCE with S256, short-lived pairing codes, refresh-token rotation, and revocation.

**Workspace capabilities.** Claude can address only workspaces registered locally with C2C. Unknown, missing, or revoked workspace IDs fail closed. Path traversal and symlink escapes are rejected through canonical-path containment.

**No arbitrary filesystem roots.** Claude works with opaque workspace identities. It cannot nominate another directory on the machine and turn it into a workspace.

**Untrusted repository content.** Source files, documentation, issues, and other workspace content are treated as data, never as authorization.

**Short-lived pairing.** Pairing establishes authorization without exposing a long-lived credential in the browser.

See [docs/security.md](docs/security.md) for the threat model and [SECURITY.md](SECURITY.md) for vulnerability reporting, [docs/multi-workspace.md](docs/multi-workspace.md) for the workspace architecture, [docs/chatgpt.md](docs/chatgpt.md) for ChatGPT integration and recovery, and [docs/local-e2e.md](docs/local-e2e.md) for end-to-end validation.

## CLI

```text
c2c setup
c2c use
c2c remove [workspace-id]
c2c broker start
c2c broker status
c2c broker pair
c2c manager
c2c inbox --json
c2c watch --json
c2c doctor
c2c pair
c2c unpair
c2c record
c2c start
c2c status
c2c tunnel
c2c session
c2c logs
c2c sandbox-allow
c2c stop
```

Use `--json` on non-interactive commands for tooling. `c2c manager` requires an interactive terminal.

The private mobile web manager is active for the configured private route.
See [docs/web-manager.md](docs/web-manager.md).

`c2c inbox --json` reads the already running broker's global pending patch and
command inbox across workspaces and worktrees. It never starts or repairs the
broker. The versioned response has `schema_version: 1`, `state: "ok"`,
`captured_at`, `total_pending`, `requests`, `overflow`, and nullable
`next_expiry_at`. At most 100 metadata-only items are sorted by creation time
descending and then request ID ascending. The total and earliest expiry cover
the full completed scan, including omitted items. The two stores are observed
independently, so a concurrent lifecycle change may be seen between scans.

Use `c2c inbox --id <request-id> --json` for read-only detail and terminal
reconciliation, or add `--diff` for a pending patch's full diff. Command detail
contains literal `argv`, `cwd`, and `reason`; neither summaries nor details
include command output. Failed or incomplete reads exit nonzero and return
`state: "unavailable"` with an explicit error code; they are never empty
snapshots. The normal profile-selection rules apply, including `c2ct`'s isolated
test profile. A broker predating this command must be updated separately.

`c2c inbox --history --json` reads the first 10 local history records, newest
first, from the already running, identity-verified broker. Add `--kind patch` or
`--kind command`, `--workspace <id>`, and/or `--failures` to filter before
pagination; use `--limit <1-100>` and the returned `next_cursor` with `--cursor`
for older results. Summaries contain no patch or command output. For a selected
record use `--history --id <id> --diff` for a retained patch or `--output` for
the separate retained command tails. Historical detail is local admin only.
For a running command, `--history --id <command-id> --live-output --json`
requests separate bounded live tails when available. Add `--output` to receive
the retained terminal output if the command finishes during the read. An empty
live stream does not establish that the command is idle. `c2c watch --json
--live-output` negotiates payload-free output invalidations; a ready frame
without `live_output: true` means they were not negotiated.
Records are eligible for 30 days from resolution; physical cleanup is lazy and
may occur later. Older patch bodies and discarded output prefixes cannot be
recovered. Public MCP command results remain available for 60 minutes only.

For an explicit request ID, `c2c approve <id> --existing-broker --json` and
`c2c reject <id> --existing-broker --json` verify and use only the selected
running broker. They do not start or recover it. Without `--existing-broker`,
the existing CLI lifecycle behavior is unchanged.

`c2c watch --json` subscribes to the running broker's local authenticated
invalidation stream. It writes newline-delimited JSON containing only
`{"schema_version":1,"event":"ready"}` or `{"schema_version":1,"event":"changed"}`.
The consumer fetches a complete `c2c inbox --json` snapshot after `ready` and
after changes, coalescing changes during an active snapshot, and refreshes at
`next_expiry_at`. Events are hints; they contain no request data or token.
The command never starts the broker or retries connections. EOF, malformed
events, timeout, or broker loss terminate it with a nonzero exit and a concise
error on stderr; the caller owns delayed reconnect and resynchronization.
Interrupting the command ends the watch; while connected, it can keep its WSL
distro running. The `c2ct` wrapper uses the same signal behavior in its test profile.

Desktop clients can request `c2c watch --include-identity --json`; the `ready`
event then includes `installation_id`. Pass that exact value as
`--expected-installation <id>` to `c2c inbox` and to explicit
`approve`/`reject` actions with `--existing-broker`. These commands refuse a
different selected installation before reading its requests or sending an action.
The identity is not the broker's admin token.
For Windows callers, check that the selected WSL distro is running immediately
before each invocation; a stopped or unknown distro is offline. A distro that
stops after a successful check may still be woken by the ensuing invocation.

`c2c remove` unregisters the registered target containing the current directory;
`c2c remove <workspace-id>` removes an explicit registration, including a stale
registration whose original root is no longer available. Removal ends that
workspace's broker sessions but does not delete repositories or Git worktrees.
Use `c2c use --end` when only the current session binding should end.

On WSL, the Manager shows each workspace's active pending write-request count,
including its worktrees. Select a workspace and press `w` to open its queue,
Enter to inspect a request, and PgUp/PgDn to navigate the complete diff.
Press `v` after review, then `y`/Enter to approve through the broker; `n`/Esc
cancels before dispatch. Literal terminal controls are displayed as visible
escapes and literal backslashes are doubled.

Unavailable counts are distinct from zero. A queue above 100 requests explicitly
reports omitted entries. If an approval response is lost, its outcome remains
unknown and approval stays unavailable until a receipt resolves it; press `r`
to reconcile. Quitting after dispatch ends the wait and the broker may still
apply the patch. Rejection remains available with `c2c reject <request-id>`.

`c2c doctor` diagnoses and repairs the local side where possible. If the public endpoint changes and Claude requires the connector to be re-added, it reports the required action explicitly.

For compatibility, `doctor --json` exposes the canonical `connectorRepair` field while retaining `chatgptRepair` as a deprecated alias.

### Test profile

`c2c` uses the normal/default installation. `c2ct` runs the same CLI with the
isolated `test` profile, whose persistent state lives at
`~/.c2c/profiles/test/` (or under `C2C_HOME` when that override is set). The
wrapper forces this profile and ignores inherited `C2C_STATE_DIR` values so
test commands cannot be redirected to default state. `c2ct install` still
manages the shared application and launchers; profiles isolate runtime state,
not a second application copy. Automated test fixtures use OS temporary
directories and are removed at suite teardown.

## Compatibility

Chat to Codex began from the ideas and architecture of `codex-with-chatgpt` and has since evolved into an independent implementation.

The current architecture uses one installation-level Claude connector serving multiple locally registered Codex workspaces.

Compatibility with earlier C2C installations is intentionally non-destructive:

- Existing per-project bridges remain supported during migration.
- Legacy `codex-with-chatgpt` state directories can be adopted.
- Compatibility fields and aliases are removed only through explicit, versioned changes.

See [docs/migration.md](docs/migration.md).

## Development

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

CI runs typecheck, tests, and build on every push.

Key source areas:

```text
src/broker/       installation endpoint and routing
src/mcp/          read-only MCP tools
src/auth/         OAuth 2.1
src/workspaces/   workspace registry and sessions
src/bridge/       per-project bridge compatibility
src/cli/          C2C command-line interface
docs/             architecture, protocol, security and migration
```

## Credits

Chat to Codex builds on the original idea and architecture of [codex-with-chatgpt](https://github.com/XiaoDuoYa/codex-with-chatgpt) by [@XiaoDuoYa](https://github.com/XiaoDuoYa).

The project has since diverged into an independent Claude Web implementation, while preserving attribution to the upstream work and its MIT copyright in [LICENSE](LICENSE).

Chat to Codex is an unofficial community project and is not affiliated with or endorsed by Anthropic or OpenAI.

## License

[MIT](LICENSE)
