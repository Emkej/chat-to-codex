# Security Model

## Trust boundaries

The desktop inbox is a local client of the existing broker. Its fixed WSL CLI
operations validate request and installation IDs; the broker's admin token stays
in WSL. Notifications contain no request payload, paths, output or token.
An explicit notification action may approve or reject its exact patch or command
request without showing the full content, as documented in the [notification actions decision](adr/notification-direct-actions.md).
Agent notifications never directly approve or reject a turn; the complete
agent detail and explicit confirmation are required locally.
A desktop-tracked command remains tracked until an authoritative terminal
receipt is observed and Windows accepts a notification, or a non-execution
outcome is confirmed. A missing receipt is never completion.

The experimental web manager uses a separate loopback listener and independent
web sessions. Its configured private route has been checked with an isolated
broker, including Android review and source filtering. Individual patch actions
are available only with the configured private forward and writer service; the
production broker uses the reviewed private route. Web command actions are not
supported. See [the operator and gate notes](web-manager.md).

The CHANGE-018 implementation adds optional Chrome push through the private
manager; it passed a temporary Android integration smoke but is not currently
deployed in production. Push
registration is bound to the existing web session, limited to validated FCM
endpoints and stored with owner-only permissions. Notifications contain no
request data or actions. An outbound push service can learn that the broker
sent a notification, and a notification is neither proof that a request remains
pending nor authority to act. The worker does not cache or fetch Inbox data.

```
OAuth authorization  →  C2C installation (one Claude connector)
Local capability     →  workspace / Codex session
Filesystem boundary  →  explicit registered root plus validated derived worktrees
```

1. **Installation** is the Claude authorization boundary. One OAuth relationship
   covers every registered Codex workspace on this machine.
2. **Workspace** is the local Codex capability boundary. Sessions track liveness;
   registry ids are opaque to the remote MCP client and map only to explicitly
   registered roots. A registered Git main worktree may additionally expose
   current, validated linked worktrees through opaque `worktreeId` values and
   bounded committed branch snapshots through `git.repository.read`.
3. **Workspace content is untrusted.** README, comments, diffs may contain
   prompt injection. Tool descriptions carry explicit warnings and never grant
   capabilities based on file content.
4. **Connector credentials stay in the OAuth boundary.** Computer Use only
   handles the one-time pairing code. Access/refresh tokens travel only inside
   the OAuth redirect/token endpoints between the connector client and the broker.
   A locally approved Codex agent has a different boundary: its workspace-write
   sandbox can read files outside the workspace, including its Codex authentication
   file, as observed in the CHANGE-019 POC.

### Legacy per-project bridge (compatibility)

Older C2C builds bound OAuth tokens to a single `workspace_id` with one bridge
per project. That model remains available via `c2c start` / `c2c serve` during
migration. New installations should use the installation-level broker (`c2c
setup`, `c2c broker start`).

## Threat model → mitigations

| Threat | Mitigation |
| --- | --- |
| MCP URL leaks | URL alone is useless: every `/mcp` request requires a valid bearer token (401 without, 403 wrong installation) |
| Pairing code brute force | 8 chars from a 31-char CSPRNG alphabet (~40 bits), 5 attempts per session, per-IP rate limit (10/min), 5-minute TTL, one-time use, session destroyed on limit |
| OAuth CSRF | `state` round-tripped verbatim; authorization requests are server-side records keyed by random ids |
| Code interception | PKCE S256 mandatory (plain rejected); authorization codes are one-time, 5-minute TTL, bound to client + redirect URI |
| Token theft | Opaque high-entropy tokens; stored only as SHA-256 hashes; access tokens live 1 h; refresh tokens rotate on every use (replay of the old one fails); revocation endpoint + `c2c unpair` / `c2c broker` revoke |
| Invented workspace id | Registry lookup fails closed; Claude cannot nominate arbitrary filesystem roots |
| Invented or stale worktree id | The broker re-enumerates the registered main worktree and fails closed; it never falls back to the main root |
| Linked-worktree overreach | A linked worktree cannot own or enumerate peers; explicit linked registration remains exact-root-only |
| Git repository redirection | Centralized Git reads remove inherited repository-location overrides such as `GIT_DIR`, `GIT_WORK_TREE`, and object-directory variables |
| Repository-ref overreach | `git.repository.read` is broker-only; repository reads require a registered main worktree and exact local/remote-tracking refs |
| Replacement or lazy-fetch behavior | Snapshot reads disable replacement objects and reject partial/promisor repositories before object access |
| Git diff execution | Snapshot comparison and existing `git_diff` disable external diff and textconv execution |
| Workspace traversal | `realpath` canonicalization; containment check against the canonical root; case-insensitive comparison on macOS/Windows |
| Symlink escape | Canonicalization resolves symlinks before the containment check |
| Sensitive files | Deny-by-default patterns (.env*, keys, SSH, cloud creds, keychains…) enforced at resolve time; `git diff` adds pathspec excludes; `.env.example` allowed |
| Oversized file / diff DoS | read_file caps lines and bytes; git_diff paginates with hard caps; search caps matches, per-file size and cumulative scan time |
| Bulk-read fanout / response DoS | `read_files` accepts at most ten items, reuses `read_file` security checks, and enforces one shared serialized-response budget with explicit per-item truncation/skips |
| History enumeration / metadata leakage | `git_history` requires exact repository refs, bounded limits and scans, filters sensitive paths, omits author emails and patch bodies, and rejects ref drift across pages |
| Capability diagnostic leakage | `workspace_info` reports only sanitized current-caller scopes and capability state; it never exposes tokens, credential metadata or other clients' grants |
| Tunnel exposure | Broker binds loopback only; public surface is HTTPS via the tunnel with OAuth on `/mcp`; `/health` through the tunnel returns only service/version/status (installation identity is loopback-only) |
| Admin API abuse | Loopback-only + random admin token (0600 runtime file) + proxy-forwarded requests rejected; unauthenticated probes get 404; session/workspace admin endpoints are not reachable through the Claude MCP tunnel |
| Stale session / revoked workspace | Session heartbeats fail closed on unknown ids; workspace removal stops new sessions; MCP reads fail closed for revoked ids |
| Log credential leakage | Logger redacts token prefixes, bearer headers, token-like parameters, and pairing-code-shaped strings |
| Prompt injection via repo | Tool descriptions state content is untrusted data; there is no direct file or command tool. `propose_patch` and `propose_text_edits` can only create pending requests; a local `c2c approve` is required before a workspace write. |

## Token & scope design

Scopes include `workspace.read`, `workspace.search`, `git.read`,
`git.repository.read`, `execution.read`, `offline_access`, and the explicitly
requested `workspace.write`. `git.repository.read` is supported and included
in broker default-read consent, while the legacy bridge's supported/default
scope sets do not include it. The write scope is supported but is never part
of default or implicit grants; `propose_patch` and `propose_text_edits` require
it. Receipt tools require `workspace.read`. Tools enforce scopes individually
(`INSUFFICIENT_SCOPE`). Existing tokens retain their recorded scopes on
refresh, so a connector must reauthorize to obtain repository access.
Broker-only `workspace.command` is also explicit and non-default: both command
creation and captured-output inspection require it. Fresh OAuth consent covers
locally approved execution and possible output disclosure, including when the
command scope is requested alone. Old tokens never acquire it on refresh.
Broker-only `agent.task` is separately authorized and non-default. It permits
model discovery, proposal, observation and interruption of an authorized turn;
it does not permit local approval. OAuth consent identifies the agent capability.
Read additions keep their separate boundaries: `read_file`, `read_files` and
`workspace_info` require `workspace.read`; `search_workspace` requires
`workspace.search`; `git_diff` requires `git.read`; and `git_compare` plus
`git_history` require `git.repository.read`.
Access tokens: 1 hour. Refresh tokens: 30 days, rotated. Installation-level
tokens authorize the broker; workspace access resolves through the local
registry and, when requested, the registered main worktree's current
Git-derived targets at request time. Repository refs are not persisted and do
not create worktrees or change Git state. Worktree paths remain local-only.

## Unified patch writes (SPEC-002 V1)

SPEC-002 V1 write requests are supported only when the broker runs on Linux/WSL.
The broker holds the installation writer with Linux `flock`; other platforms
fail closed with `WRITE_OWNER_UNAVAILABLE`. Windows support is deferred to
future separately validated work, and macOS is out of scope unless separately
proposed. Neither platform's validation is a V1 completion condition.

If write ownership is unavailable, the broker leaves the SPEC-002 write
service, MCP write tools, and write-request admin router absent while retaining
the existing read-only MCP surface.

The observed ChatGPT host result is Probe A `BLOCKED` and Probe B `SUPPORTED`.
The shipped path is `propose_patch` or `propose_text_edits` plus local `c2c approve`; native
`apply_patch` and the conditional manual clipboard/file/stdin import are not
shipped. See the [capability probe evidence](verification/artifacts/spec-002/mcp-write-probes.md).

`propose_patch` accepts a unified text patch for create/update operations within
the selected workspace or worktree. `propose_text_edits` accepts exact literal
replacements for existing UTF-8 text files and converts them into that same
unified patch representation. Both tools prepare and validate the full patch,
then store a pending C2C request; neither mutates project files.
The local broker re-resolves the target and rechecks security and content
preconditions when `c2c approve` runs. Broker requests share one exclusive
installation writer and serialized write lifecycle.

The shared boundary rejects workspace `.git` and `.c2c` control paths,
`.c2c.json`, `.c2cignore`, sensitive paths, symlink escapes,
delete/rename/move, binary and mode-only changes. It also protects the
canonical C2C installation state directory and C2C home roots. A patch is
limited to 1 MiB, 50 files, and 1 MiB per source/result file; updates require
the exact original-byte SHA-256 precondition. The patch lifecycle never executes
commands. These checks serialize C2C writes and detect stale targets; they do
not control arbitrary external filesystem writers.

After an applied receipt, ChatGPT must independently re-read affected files
and inspect the relevant diff before reporting success. A receipt or matching
hash alone does not establish semantic correctness.

## Approved commands (SPEC-004 V1)

`request_command` only creates pending state. The user must deliberately run
`c2c approve cr_...` locally; remote clients cannot approve, reject, list, retry
or cancel commands. Local routes reuse loopback/admin-token protection and reject
proxy-forwarded requests. No-id approval/rejection continues to select patches
only. Cwd is canonicalized within the selected target at creation and before
spawn; argv boundaries are immutable, with no implicit shell parsing or env input.

**Approval is not a sandbox.** Approved programs run as the broker's local user
with its derived environment. They may access secrets, files outside cwd, the
network and Git, including destructive effects. Explicit shells/interpreters are
allowed. There is no rollback, executable pinning or secret redaction guarantee.
Captured output may disclose arbitrary local data; it is never sent to normal
C2C logs. CLI argv/reason/output escape terminal controls, including in JSON mode.

A durable running claim prevents automatic retry, including after response loss,
timeout or restart; this is not an exactly-once OS creation guarantee. One running
slot includes capture and persistence. A ten-minute deadline plus at most five
seconds local cleanup bounds waits. Live cleanup uses pidfd-bound group signaling
only when supported, otherwise verified-leader/no-signal fallback. Restart can
signal only the verified leader; descendants may survive either degraded cleanup
or deliberate session escape. No numeric check-then-killpg path exists.

Each retained stream is capped at 256 KiB; remote responses default to 8192 bytes
per stream and allow 0–65536. Size truncation is distinct from incomplete capture.
Terminal persistence failure blocks additional execution approvals until broker
restart/repair, without claiming terminal success. Approval transport loss or
cancellation is an unknown outcome reconciled by inspecting the same request id.

## Storage

Agent proposals and results are owner-only records. Prompts are limited to
64 KiB and summaries to 8 KiB. Lists and watch notifications omit them. Expired
terminal thread groups are hidden after 30 days and the running broker retries
physical deletion; no deletion timer runs while the broker is stopped. An
ambiguous start remains unknown and holds its target until local verification.
The owner accepts the local OS account as the trust boundary: a process with
that account's broker-admin access can emulate local review; remote MCP cannot
approve. The sandbox read and network observations are recorded in
[the S0 evidence](verification/artifacts/change-019/s0-preflight.md).

State lives under the C2C state directory (`~/.c2c/state` after systemwide
install, or the OS app-data convention), directories 0700, files 0600. Named
tunnel metadata lives there too — never in the project. Only SHA-256 hashes of
tokens are persisted.

Command and patch JSON live in owner-only atomic records under the existing
installation writer lease. Pending TTL and ordinary/MCP command-result access
are sixty minutes; explicitly privileged local history is eligible for 30 days
from resolution. Original bounded manual patches and separate command output
tails may contain secrets. History summaries, notifications, watch events,
ordinary patch receipts, public MCP and the private mobile manager do not expose
terminal bodies. Selected local detail requires the loopback admin boundary;
returning a raw diff or command streams additionally requires explicit selection.
Reads are observational; cleanup is lazy during
startup and lifecycle operations. The cutoff is not a deletion deadline:
sensitive data may remain on disk indefinitely while the broker is idle or stopped.
The derived owner-only history index also contains workspace identifiers and
command executable/reason, but no patch, remaining arguments or output. Its
entries are removed with their source and orphaned entries are swept on startup.
The in-memory history list assumes the leased broker is the sole writer; edits
outside it become visible after catalog rebuild. Detail and approval re-read the
authoritative source and never use the catalog to authorize an action.
When index cleanup is inaccessible, physical deletion is deferred until retry;
expired patches remain ineligible for approval, and aged pending patch bodies
are discarded even if their receipt must remain.

**V1 limitation**: client registrations and token hashes are file-based rather
than OS-keychain-based. Raw tokens are never written anywhere.

## Direct capabilities Claude does not have

Claude cannot directly write/delete files, run shell commands, commit, register
workspaces, select arbitrary filesystem roots, nominate worktree paths, or
create Codex sessions. The broker exposes no general-purpose file writer or
direct command executor. An explicitly authorized client may submit a narrow unified-text
proposal; only the local C2C approval path applies it. A client may select only
an opaque registered workspace id and optional opaque derived worktree id
validated by the broker. With `git.repository.read`, it may also request
bounded content from exact branch refs through `list_branches`, `git_browse`,
`git_search`, and `git_compare`; these calls cannot fetch, checkout, or mutate
the repository.

It may also request bounded current-workspace reads through `read_file`,
`read_files`, `search_workspace`, `git_diff`, and `workspace_info`, or bounded
commit metadata through `git_history`. These operations retain their existing
path, scope, ref and output limits; capability diagnostics do not imply that a
remote connector has refreshed its own tool list.

Separately, `workspace.command` permits one-shot command requests and bounded
receipt reads. Only explicit local id approval starts the stored command.
