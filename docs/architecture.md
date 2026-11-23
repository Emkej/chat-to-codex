# Architecture

```
             ┌───────────────────────────┐
             │       Claude Web          │
             │  Reason / Plan / Review   │
             └──────────┬──────────▲─────┘
                        │          │
               MCP      │          │ Conversation
            Data Plane  │          │ Control Plane
                        ▼          │
             ┌─────────────────────┐
             │ C2C Installation Broker │
             │ MCP: 14 broker reads,   │
             │ proposals, receipts     │
             │  OAuth AS + PRM     │
             │  Pairing Manager    │
             │  Tunnel Manager     │
             │  Admin API (local)  │
             │  Write-request service │
             └──────────┬──────────┘
                        │ scoped reads / approved patch or command
                        ▼
             ┌─────────────────────┐
             │ Registered Workspace│
             │ + optional worktree │
             └──────────▲──────────┘
                        │ edit / shell / git / test
             ┌──────────┴──────────┐
             │  Codex Harness      │
             └─────────────────────┘
```

## Principles

- **Bring your AI chat sessions to Codex.** The bridge never re-implements a coding harness.
- **Conversation = control plane**: tiny `[C2C]` state messages (< 1 KB).
- **MCP = data plane**: Claude pulls files/diffs/search results itself.
- **No direct remote writer or executor**: `propose_patch` and
  `propose_text_edits` can create pending requests when Probe B is supported;
  the local `c2c approve` path performs the workspace write through the shared
  policy.
  `request_command` stores exact argv/cwd for one explicit local approval;
  it never executes at creation. Approval is not sandboxing.
- **The registered workspace is the durable security boundary**: the broker may
  select a validated derived worktree beneath a registered Git main worktree.
- **Repository refs are a separate read boundary**: only a registered main
  worktree can authorize exact branch snapshots, and the `git.repository.read`
  scope protects that broader view.

## Components (src/)

| Module | Responsibility |
| --- | --- |
| `bridge/` | Express app assembly, loopback-only listener, port fallback, runtime state, admin API |
| `mcp/` | Broker McpServer with scoped readers, patch proposals and receipts, separately scoped command tools, and `agent.task` tools; legacy bridge remains read-only. Stateless Streamable HTTP transport (fresh server per request, JSON responses) |
| `write-requests/` | Exact unified-text patch preparation, protected-path/precondition checks, broker lifecycle serialization, staging/rollback, and terminal receipt persistence |
| `command-requests/` | Separate command store, observational receipts, serialized one-attempt lifecycle, exact argv runner, bounded capture and pidfd-safe interruption/recovery |
| `agent-requests/` | Locally approved Codex App Server turns, durable lifecycle and native thread mapping, conservative recovery, bounded summaries and retention |
| `auth/` | OAuth 2.1 authorization server: discovery metadata (RFC 8414 + Protected Resource Metadata), dynamic client registration (RFC 7591), authorization-code + PKCE (S256 only), refresh rotation, revocation (RFC 7009). Opaque tokens stored as SHA-256 hashes |
| `pairing/` | PairingCode lifecycle: CSPRNG generation, TTL, attempt limits, IP rate limit, one-time use |
| `workspace/` | Canonical-path containment (realpath of deepest existing ancestor), sensitive-file policy, `.c2cignore`, paginated read/list, ripgrep search with Node fallback, git status/diff with pagination |
| `tunnel/` | `TunnelProvider` interface + Cloudflare Quick and workspace-configured Named Tunnel implementations; business logic is vendor-agnostic |
| `execution/` | JSONL execution records written by `c2c record`, read by `execution_summary` / `test_status` |
| `process/` | Daemon spawn/reuse, health probing, graceful shutdown |
| `cli/` | `c2c` commands; `--json` everywhere for the Skill |
| `manager/` | WSL interactive overview, bounded broker observations, scoped request/diff review and explicitly confirmed approval through the existing lifecycle |
| `config/`, `logger/` | OS-convention state dir, secret-redacting logger |

## Request lifecycles

**Desktop inbox transport**: the Windows client keeps one `c2c watch
--include-identity --json` process subscribed to the broker's authenticated
loopback invalidations. Each ready or change triggers a bounded, identity-checked
inbox observation; events contain no request data and are not a durable log.
The Windows client checks that the selected WSL distribution is running before
each invocation and does not start or recover the broker. A watch can keep WSL
running, and the accepted check-to-exec race can exceptionally wake it.

**MCP call**: remote MCP client → tunnel (https) → broker `/mcp` → bearer
middleware (401/403) → stateless StreamableHTTP transport → broker target
resolver (`workspace` + optional opaque `worktree`) → workspace layer (path
containment → ignore rules → pagination) → JSON result.

**Broker target model**:

```text
registered workspace
        ↓
optional validated derived worktree
        ↓
existing Workspace/read/search/Git primitives
```

The registry id and optional worktree id are the only remote selectors. Git
worktree paths and repository identity remain local to the broker.

Repository-ref calls use the registered workspace id plus an exact local or
remote-tracking branch ref. They resolve a main-worktree repository owner,
then read an immutable commit snapshot without checkout, fetch, or persistent
snapshot state. `list_worktrees` describes checked-out linked worktrees only;
absence there does not imply that a branch ref is absent.

**Approved patch lifecycle**: `propose_patch` and `propose_text_edits` require
explicit `workspace.write`, resolve the same workspace/worktree target, and
persist one pending receipt without changing project files. Local `c2c approve`
or `c2c reject` uses the loopback token-protected admin API and the same
broker-owned write service. The installation broker acquires exclusive
write-state ownership before serving; its lifecycle mutex serializes C2C
proposals, approvals, and rejections. The service revalidates writes; the
legacy `src/bridge/server.ts` remains read-only. External filesystem writers
are outside this lock boundary.

**Manager write-request observation**: the guarded local
`GET /admin/write-requests/observe` endpoint scans the inventory asynchronously
under that same lifecycle mutex. One five-second deadline covers transport,
queueing and sequential record reads. A complete scan aggregates exact workspace
counts and retains at most 100 receipt entries for a selected workspace, with
explicit overflow. Failed/incomplete scans supply no partial projection.
`GET /admin/write-requests/observe/:id?workspaceId=...` returns same-id receipt
metadata; `includePatch=true` transfers only a selected pending patch. These
reads project expiry without persisting transitions or pruning. Existing CLI
reads keep their explicit lazy cleanup semantics.

The Manager uses its existing status refresh and foreground guard. Diff display
escapes controls without altering broker patch bytes. Confirmed approval calls
the existing `POST /admin/write-requests/:id/approve`; it applies, rather than
merely acknowledging, the request. Lost responses retain an unresolved id,
disable approval and reconcile through the receipt-only read without retrying
the POST. Cancelling a dispatched wait does not undo broker effects.

**Approved commands (SPEC-004, Linux/WSL)**: broker-only `request_command` and
`get_command_request` require explicit, non-default `workspace.command`.
The existing target resolver stores concrete workspace/worktree ids; omitted
workspace is valid only with one registration. Local `c2c approve cr_...`
revalidates cwd, persists a running claim, then invokes exact argv without an
implicit shell or stdin/TTY. The response confirms startup only after Node's
`spawn` event. One command occupies the installation slot until child close,
natural stdout/stderr EOF and terminal persistence; nonzero exit is completed.
The patch service and mutex remain separate. Both domains reuse the existing
installation writer lease and `.write-requests-owner.lock` physical key.

The fixed ten-minute execution/capture deadline remains active after leader
exit. Each stream retains a 256 KiB tail while continuously draining; remote
reads project 8192 UTF-8 bytes by default, optionally 0–65536 per stream.
Interruption retires local pipes/listeners/handles within five further seconds,
using a verified leader pidfd for runtime-supported group signaling, or safe
leader-only/no-signal fallback. Restart signals only a verified surviving leader,
records `BROKER_RESTART`, and never retries. Descendants may survive; OS spawn
and identity persistence have a residual crash window. A terminal persistence
failure pins running visibility and blocks further approvals in that process.

Command reads never persist expiry or prune. Pending approval and ordinary/MCP
terminal read windows are each sixty minutes; privileged local history has a
separate 30-day eligibility window. The local admin history adapter seeks bounded
pages in a broker-owned ordered, body-free metadata catalog rebuilt at startup.
It assumes the broker holding the writer lease is the only writer; out-of-band
edits appear on rebuild. When the catalog is unavailable it scans both stores
incrementally with one deadline. Source files remain authoritative for detail
and actions, and stale or invalid persisted entries fall back to them. See
[the history index decision](adr/request-history-index.md). Its selected detail explicitly opts
in to original patch or retained command tails; watch messages remain body-free.
Patch and command startup and lifecycle operations clean aged records lazily;
idle/stopped brokers can retain files indefinitely. Command initialization
failure omits this capability while keeping patch tools and unrelated reads
available; agent starts also fail closed until command recovery succeeds.

**Agent turns (CHANGE-019)**: `agent.task` is a separate non-default scope for
model discovery, proposing a turn, reading its bounded status/result and
interrupting an already authorized turn. Proposal creation starts no process.
Every turn needs a fresh local review of the complete immutable prompt, target,
model, effort, sandbox and warning. The broker claims the request and target
before launching a local stdio App Server, records the native thread ID before
starting a turn, and never automatically retries an ambiguous start. Unknown
turns retain their reservation until locally verified inactive. Agent terminal
records become ineligible 30 days after the latest resolution in their native
thread group; the running broker schedules deletion and retries failures, while
active records are retained. Deletion cannot run while the broker is stopped. The Inbox
watch carries invalidations only. Desktop notification buttons remain limited
to patches and commands. See [CHANGE-019](changes/change-019-codex-app-server-task-runner.md)
and [the overlap boundary](adr/agent-command-overlap-boundary.md).

The broker starter treats its default 20-second deadline as an idle limit while
the spawned broker reports completed recovery work over its private IPC channel.
An explicit startup timeout remains absolute. Recovery still completes before
the listener opens; see [the startup progress decision](adr/broker-startup-progress.md).

SPEC-002 V1 write ownership is supported only on Linux/WSL, where the broker
uses `flock`. Other platforms fail closed with `WRITE_OWNER_UNAVAILABLE`;
Windows support is deferred to future separately validated work, and macOS is
out of scope unless separately proposed.

When write ownership is unavailable, the broker omits the SPEC-002 write
service, MCP write tools, and write-request admin router; its existing
read-only MCP surface can still start. This does not extend V1 write support.

The Probe A/B result selects the shipped MCP surface. A blocked / B supported
ships proposal plus local approval, not native `apply_patch` or manual import.
See the [capability evidence](verification/artifacts/spec-002/mcp-write-probes.md).

| Probe A | Probe B | MCP/write surface |
| --- | --- | --- |
| supported | supported | Reads, host-confirmed direct patch write, and proposal |
| supported | blocked | Reads and host-confirmed direct patch write; manual local import fallback |
| blocked | supported | Reads, proposal, and local broker approval (current outcome) |
| blocked | blocked | Existing read-only MCP surface |

**Authorization**: 401 with `WWW-Authenticate: resource_metadata=…` →
`/.well-known/oauth-protected-resource/mcp` → AS metadata → DCR →
`/oauth/authorize` (HTML pairing page) → pairing code verified → 302 with
authorization code → `/oauth/token` (PKCE S256) → access + refresh tokens.

**Ports**: prefer 48765, bind 127.0.0.1 only. On conflict, `/health` identifies
whether the occupant is a c2c bridge for the same workspace (reuse) or not
(fall back to an ephemeral port). Configuration follows automatically via the
runtime state file; users never see ports.

**Tunnel**: default is a Cloudflare Quick Tunnel (`cloudflared tunnel --url …`).
The URL changes per start, so `c2c doctor` can restart it and tell the Skill to
Delete + recreate that workspace's Claude connector. A workspace may instead
choose a named hostname once (`c2c tunnel choose --mode named`). The Skill asks
before the first public URL exists; `cloudflared tunnel login` is the only extra
user step. Tunnel name, hostname and preference live under the OS state dir
(`tunnels/<workspaceId>.json`), never in the project. Named starts use
`cloudflared tunnel --url … run <name>` so the public URL stays stable. If named
provisioning fails, C2C falls back to Quick Tunnel. If a named tunnel later
drops, doctor asks for a Cloudflare re-login (`namedRepair`) instead of
rotating the Claude connector.
