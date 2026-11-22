# CHANGE-015: Private Mobile Web Manager for C2C

- **Status:** Active in production; Android pairing and inbox confirmed
- **Date:** 2026-11-22
- **Project:** `chat-to-codex` (broker and management web); related but independent Windows Tauri GUI
- **Number:** `015` (next available local CHANGE number verified on 2026-11-22)
- **Authority:** Existing broker-owned request services and admin security boundary; SPEC-002 and SPEC-004 remain authoritative until explicitly amended
- **Related:** CHANGE-014 shared inbox and Windows notifications (integrated in `main`)

**CHANGE-016 boundary:** Desktop-only local history does not add history, terminal patch-body or command-output endpoints to this private mobile manager.

**CHANGE-017 supersession (2026-11-22):** Its mobile UX may offer **Reject from a valid pending Inbox item without opening the diff**, but only after a clear unreviewed-diff warning, exact-ID/target confirmation and the unchanged authenticated broker-side safeguards. **Approve still requires a successfully loaded and validated complete diff and an explicit confirmation.** All other CHANGE-015 security/transport rules remain in force; see SPEC-002's CHANGE-017 amendment.

## 1. Problem and outcome

C2C pending patch and command requests can already be reviewed and approved locally through `c2c`/`c2ct` and the WSL Manager. The Windows GUI provides a separate local notification surface, but does not solve approval from a phone away from the workstation.

**Goal:** Provide a responsive, private web UI reachable from the user's phone over the existing Headscale/Tailscale network. It must show pending requests, permit full review, and submit an explicit approve/reject action **through the existing C2C service**. No public approval endpoint and no duplicate write or execution engine.

Successful use case: a request arrives while the workstation is running; the phone opens C2C Web Manager, displays the exact target and proposed changes/command, explicitly approves or rejects, and then shows the authoritative broker receipt. Windows GUI and CLI observe the same final status.

## 2. Verified baseline and preflight gap

Local `chat-to-codex` checkout inspected on 2026-11-22: `main` at `385e1c9`, no staged/unstaged changes, with CHANGE-014 and CHANGE-015 untracked.

- `src/broker/server.ts` mounts both `/admin/write-requests` and `/admin/command-requests` on the existing Express application alongside OAuth and public `/mcp`; `src/bridge/admin-guard.ts` requires loopback plus an admin token and rejects proxy-forwarded calls.
- `src/write-requests/service.ts` owns patch validation, apply/reject and receipts. The bounded global `/admin/write-requests/observe` read returns counts but not a global list of pending patch receipts (`src/write-requests/observation.ts`).
- `src/command-requests/service.ts` currently calls synchronous `CommandRequestStore.list()` for pending command inventory; it parses stored command records, including retained output. This is unsuitable for frequent mobile/desktop scans.
- Existing CLI, Manager, SPEC-002 and SPEC-004 establish explicit local approval and same-ID reconciliation. SPEC-004 §9 explicitly forbids remote command approval/rejection; a private mobile operator is a **new trust boundary**, not an automatic extension of local admin authorization.
- CHANGE-014 already proposes a shared bounded patch+command observation contract. Reuse that contract, whether delivered by CHANGE-014 first or implemented once here.

**S0 still must verify:** actual Headscale/WSL private HTTPS reachability, ACLs, selected installation/profile, usable session/auth patterns, and the separate-listener routing behavior. The Windows GUI's implementation state and final CHANGE-014 transport are not established by its draft.

## 3. Scope

### In scope — MVP

1. **Mobile-first inbox:** pending patch requests across registered workspaces and derived worktrees; counts and explicit unavailable/overflow states; identify request type, target, age/expiry and per-file change totals.
2. **Patch detail:** exact request ID and target, bounded full unified diff with safe rendering, file navigation and readable wrapping/horizontal scroll. No silent truncation. Disabled actions until the review content has been loaded successfully.
3. **Patch actions:** individual Approve and Reject with a confirmation that names the request and target. Submit using the existing broker-owned lifecycle, not through MCP or a new patch applier.
4. **Command detail:** inspect exact argv elements, cwd, reason and expiry. Show that approved commands execute with local-user privileges and are not sandboxed.
5. **Authoritative state:** explicit loading, empty, expired, stale, rejected, applied, failed and unavailable states. Ambiguous responses enter **unknown outcome**: disable repeat approval and reconcile the *same ID* via observational read.
6. **Private access:** usable only over an authenticated private-network route and an independently authenticated web session; no public tunnel exposure for management actions.
7. **Desktop browser support:** the same responsive UI also works on a workstation. No separate mobile app is necessary.

### Authorization-policy gate and deferred command actions

**Patch approve/reject (S2) is authorized by the 2026-11-22 SPEC-002 amendment** after the S0/S1 private-network and security gates. Following private route and Android checks, the production broker enables these actions only with the configured private SSH forward and writer service. This does **not** grant approval to MCP/OAuth clients or expose `/admin` remotely.

**Command approve/reject is not authorized by this CHANGE.** SPEC-004 §9 explicitly forbids remote approval/rejection. Command requests remain read-only in the mobile UI; any later command action needs an explicit amendment to SPEC-004, with its own review and verification gate. Existing local CLI approval remains available.

### Out of scope

Public Internet access or Cloudflare-hosted management endpoints; mobile push/web-push notifications; an Android app; PWA offline mode; a new database; account management or multi-user roles; request creation/editing; arbitrary shell input; bulk approval; auto-approval; background execution from the browser; a new audit/event platform; redesign of CHANGE-014 or the existing Manager; duplication of broker validation, persistence or rollback code.

## 4. Architecture and ownership

```text
Phone browser (Headscale private network)
       |
       | private HTTPS + device/session authentication
       v
C2C Web Manager (same-origin static UI + narrow management routes)
       |
       | direct in-process broker service call
       v
C2C installation broker (single authoritative request lifecycle)
       |
       +-- patch request service -> existing apply/reject/receipts
       +-- command request service -> existing execute/reject/receipts

Windows Tauri tray and CLI remain independent consumers of broker state.
```

- Use **one additional, minimal Express app/handler in the existing Node broker process**, served from a separate private management listener and origin. Do **not** attach that listener to the existing Express app: it also contains OAuth, `/mcp`, and `/admin`. The management app explicitly allows only static assets, pairing/session, bounded observations/details, and (after the SPEC-002 decision) per-ID patch actions. Keep it absent/disabled until configured and never attach it to the Cloudflare tunnel.
- The management listener shares the broker lifecycle: if either listener fails to start, close any listener already started; on broker shutdown, close both listeners and active management connections. No independent management daemon, restart loop, or recovery mechanism.
- The owner accepted [the private web forward ADR](../adr/private-web-forward.md): the existing mini PC Caddy terminates private HTTPS and a broker-owned SSH reverse forward connects its loopback to the WSL listener. Failed forward startup fails closed; unexpected forward loss disables the web listener without an automatic restart loop. Deployment and S0/S1 gates remain required.
- Route management requests **directly to the existing broker-owned services**, not through HTTP proxying `/admin`, a CLI subprocess, or a parallel request engine. Never send the admin token, broker runtime state or local credentials to the phone. Keep distinct Host/Origin expectations at the management boundary; do not trust proxy-injected identity.
- Share **one broker-owned bounded inbox observation contract** with CHANGE-014 and CLI: combined patch+command counts and up to 100 metadata entries, one complete-scan deadline, explicit overflow/incomplete state, selected full detail and receipt-only same-ID reconciliation. If CHANGE-014 has not delivered this shared contract, implement it once as a prerequisite and align both documents. Avoid per-workspace fan-out; command observation must not synchronously load the entire stored history/output on each poll.
- Preserve existing platform ownership: broker/writer stay in Linux/WSL. The browser never touches project files, worktrees, OS commands or local credentials. No new persistence for request data. Use owner-only C2C state for necessary authenticated web sessions; no new database.
- Prefer static HTML/CSS with minimal client-side TypeScript/JavaScript over a new SSR framework, generic REST API or application infrastructure.

## 5. Network and authentication boundary

**Hard requirements (fail closed):**

1. Bind the browser-facing service to loopback and expose it through an explicitly configured **private** reverse proxy, or bind only to the verified private interface with equivalent firewall controls. Do not reuse the Cloudflare `/mcp` tunnel, enable Tailscale Funnel, or listen publicly/at `0.0.0.0` by default.
2. Enforce HTTPS at the phone-facing origin. Confirm the actual Headscale deployment can provide this before implementing; Tailscale Serve depends on tailnet HTTPS configuration and cannot be assumed to work identically with Headscale. If HTTPS/private routing is unavailable, **block remote approval** and document the missing prerequisite instead of falling back to public HTTP.
3. Restrict the private-network ACL to authorized devices, but require independent app authentication. For this single-operator MVP, use a short-lived, one-time **locally issued** pairing code (limited attempts, stored/verified securely), then a random server-side session identified only by a Secure/HttpOnly/SameSite cookie. Store only a hash of a persistent session secret in owner-only C2C state, with a fixed expiry of 30 days; do not require re-pairing merely because the broker restarts. Provide logout and a simple **revoke-all-web-sessions** local operator action. No accounts, roles, OAuth provider, per-device UI or database. Never expose the broker admin token, session secret or pairing code in browser JS assets, URL parameters, localStorage or logs.
4. Enforce same-origin requests, an allowlisted management Host/Origin and CSRF protection for state changes (including pairing, logout and patch action). Refuse untrusted forwarded identity headers. Do not rely on obscurity of the hostname, opaque request IDs or Tailnet membership alone.
5. Return sanitized error messages, disallow caching of request details, prevent diff/argv HTML injection, enforce existing payload/read limits, and apply basic request/failed-auth rate limiting. Avoid logging credentials, patches, command output or session tokens.
6. Re-check identity/authorization and pending state **when the action is dispatched**. Do not trust client-side statuses or selectors. No approve-all, unattended actions or automatic retries.

The precise private HTTPS mechanism is a **preflight decision**, not a new infrastructure project. Prefer an existing working Headscale proxy/HTTPS path and document the concrete configuration. Keep exposure off when not configured.

## 6. UI and interaction contract

- **Inbox:** one compact list; default `Pending`; optional workspace filter; distinguish patch vs command. List entries include project/worktree, request ID, request type and expiry. Consume the shared **complete, bounded** broker observation: exact combined count, max 100 listed metadata requests and explicit overflow/unavailable. Never turn an incomplete source into an empty or partial-success inbox.
- **Patch review:** readable per-file diff, preserved +/- markers, visible total and truncation/overflow status. Select full detail before enabling Approve. Large diffs may paginate, but review must make incompleteness explicit; no approval if the complete authoritative payload cannot be reviewed within supported limits.
- **Command review:** unabridged argv array with element boundaries, cwd, reason, and an explicit local-user execution warning. Never infer a safe command from an abbreviated preview.
- **Actions:** one per-request confirmation naming action, ID, type and target; disable while dispatching. Reject must be confirmed, including when initiated directly from Inbox under CHANGE-017's explicit exception; do not create a second workflow or audit schema.
- **Outcome:** treat a successful broker response as an action receipt, not as independent correctness verification. After transport interruption, show `Outcome unknown — checking` and reconcile the same ID without application-level automatic resubmission. A `pending` read alone does not prove the original dispatch never occurred. Keep repeat action disabled during in-session uncertainty; after reload or a verified `pending` state, any new **Approve** attempt requires fresh full review and explicit confirmation, while **Reject** may follow CHANGE-017's narrower confirmed Inbox action without a diff review; broker-side serialization/revalidation remains authoritative. Browser transports can retry a POST after a lost connection: the owner authorized a bounded, process-local one-use attempt guard on 2026-11-22. It denies replay before dispatch, retains completed IDs briefly, never expires an in-flight attempt, and fails closed at capacity. It is not durable across broker restarts and does not replace lifecycle serialization or same-ID reconciliation.
- **Freshness:** one completion-driven, non-overlapping poll while the tab is visible (initial target 10 s, subject to S0 read-cost observation), plus a coalesced immediate refresh after an action or on visibility return. Pause when hidden and stop/cancel pending work on logout/unmount. Read-only observation must not launch or recover a stopped broker or WSL distro. Reuse an existing event stream only if it demonstrably simplifies the flow; no new bus, SSE or push infrastructure for this change.
- **Accessibility:** functional at mobile widths, accessible buttons/focus states, descriptive status text, no hover-only actions, no accidental approval from a notification tap.

## 7. Delivery stages

| Stage | Scope | Gate |
| --- | --- | --- |
| S0 — preflight | Confirm network/HTTPS/ACL/WSL route, distinct management listener and broker lifecycle, existing auth conventions and shared bounded observation design; record read/idle costs | Network verification is required before remote exposure or S1 acceptance |
| S1 — private read-only UI | Authenticated private web origin, shared broker inbox, patch/command details, safe rendering, bounded refresh; functional logout/revoke-all, verified origin isolation and minimum operator instructions for access shutdown | May ship independently only after S0 and these read-only security gates pass |
| S2 — patch actions | Exact-ID confirm/approve/reject, authoritative receipts, unknown-outcome reconciliation, focused security tests | SPEC-002 amended; activation remains blocked until S0/S1 gates |
| S3 — command actions | Deferred to a separate future decision/change; command review stays read-only | **Not authorized here; SPEC-004 §9 remains authoritative** |
| S4 — integration/documentation | Complete operator documentation and optional Windows GUI link if already supported cleanly | No duplicated notification engine |

Keep stages independent when possible. Do not start a new Windows UI implementation as part of this change.

## 8. Acceptance criteria and verification

**Functional**

1. A pending patch in either main workspace or derived worktree appears under its exact target and ID, and the authoritative diff matches the CLI. Expired or stale requests cannot be approved.
2. Approve/reject from phone changes the same broker record that `c2c pending` and Windows GUI observe. No second request record or write engine is created.
3. A broker-down, private-network-down, unauthorized, malformed, oversized, or incomplete response fails closed with explicit UI state.
4. A response lost **after** action dispatch does not trigger an application-level repeat. A transport replay of the same one-use attempt is denied before a second dispatch. The same ID is reconciled observationally; unresolved outcomes remain visible while the session is active. A fresh attempt after a reload or verified `pending` read requires the complete review and explicit confirmation again; server-side pending/stale/serialization checks prevent duplicate application.
5. Command detail displays exact argv boundaries, cwd and execution warning. The web UI has **no command approve/reject endpoint or control** in this CHANGE. No command request is executed by viewing it.
6. The UI is usable on Android Chrome in portrait orientation and on a desktop browser; long filenames, diffs and long argv do not hide the action target or lead to accidental approval.

**Security / operations**

7. The private management origin cannot be reached from the public Internet or C2C Cloudflare tunnel. **Directly test both routing directions:** `/admin`, `/mcp` and OAuth are absent from the management origin, and web pairing/session/action routes are absent from the public MCP origin. Unauthorized private-network clients receive no request metadata or actions.
8. Forged Host/Origin/forwarded headers, CSRF, malicious diff HTML, pairing-code replay/brute force, expired/revoked sessions and unauthenticated per-ID POSTs are denied at the web handler. Secrets do not appear in client assets, URLs or logs. Browser-side button disabling is not an authorization control.
9. **Before shipping S1**, confirm private HTTPS and least-privilege access **in the actual Headscale + WSL deployment**; demonstrate phone access, public unreachability, session persistence across a normal broker restart, logout/revoke-all, session expiry and a minimal documented way to disable web access. Verify both listeners close on broker shutdown and clean up after a partial startup failure. If S0 cannot prove the route, keep web exposure disabled.
10. Focused tests verify one complete bounded patch+command observation (exact count, top 100/overflow, command scans without eagerly materializing all retained output, deadline/cancellation/incomplete-source failure), non-overlapping visible-tab refresh, canonical patch service delegation and same-ID unknown-outcome reconciliation including reload/new confirmation. Confirm the web listener exists only as part of the running broker, with no web-triggered broker startup; the Windows/WSL no-wake race test remains owned by CHANGE-014. Verify expired/stale/duplicate patch actions are rejected by the broker and command mutation routes are absent. Run relevant existing regression tests plus typecheck/build; do not add an unrelated full-suite gate.

## 9. Design rationale and risks

- **Why web + existing Tauri:** Windows native notifications and tray are better provided by Tauri; mobile web solves remote approval without duplicating platform-specific clients.
- **Why private, not public:** patch approval changes files and command approval can run arbitrary programs with local-user permissions. Public hosting increases the threat surface with little benefit for a single-user setup.
- **Why existing broker:** the key invariants are transaction/revalidation, serialization and receipt history; a parallel web action engine would be a correctness and maintenance regression.
- **Why polling first:** a foreground mobile inbox is not a real-time push-notification system. Bounded visible-tab polling is substantially simpler than new SSE/pubsub or background wake-up machinery; revisit only if measured UX is inadequate.
- **Primary risk:** a compromised phone/session or misconfigured private proxy could grant dangerous local approval authority. Mitigation: distinct authenticated management origin, network ACLs, CSRF protection, explicit per-request confirmation and easy session revocation. This risk is materially greater for command requests, hence the S3 gate.

## 10. Decision and next step

**Decision:** Proceed with local implementation; activate S1 and S2 only after the private access and security gates pass. SPEC-002 permits private web-operator patch actions under those gates. Command actions (S3) require a separate change to SPEC-004 and are not included in this approval. Push notifications and PWA installation remain out of scope.

**Preflight outcome:** CHANGE-014's shared inbox is integrated. The approved Android → Headscale → mini PC Caddy → SSH → WSL route, source allowlist, session restart/revocation and scoped separation from public `/mcp` were exercised with an isolated broker; see the CHANGE-015 verification artifacts for exact coverage and limits.

On 2026-11-22 the owner deferred network verification and requested local implementation to continue. This does not approve remote exposure or waive the S1 security and acceptance gates.

The shared CHANGE-014 inbox was integrated into `main` as `d0f5467`. The private route and Android patch approval were exercised with an isolated broker and disposable data. The production broker is upgraded and its Android inbox has been checked. Command actions remain unavailable.

For an isolated local test, start a fresh broker with both `C2C_WEB_ORIGIN` (the exact HTTPS origin) and `C2C_WEB_PORT` (a free loopback port) set. With that broker already running, `c2c web pair` issues a one-time code and `c2c web revoke-all` invalidates all web sessions. Unset both variables and restart the broker to disable the listener. These settings alone do not establish or authorize a private HTTPS route; verify the network and proxy gates before exposing it to a phone.

### Execution ledger

| Stage | State | Remaining work |
| --- | --- | --- |
| S0 | Completed for the verified private route | The approved mini PC Caddy, restricted SSH forward and AdGuard rewrite are configured; Android review, direct public probes and controlled real-peer allow/deny checks passed. |
| S1 | Completed for the isolated broker | Private TLS, authentication, inbox, session restart/revocation and origin isolation passed through the real proxy; Android displayed the exact diff. A forged Host reaches no manager route but receives Caddy's empty 200 rather than an explicit edge 4xx; the management handler itself rejects it. Web-only per-file totals use the same bounded scan; the existing CLI response is unchanged. |
| S2 | Completed for the isolated broker | SPEC-002 amendment approved; patch actions are wired for the private SSH forward. Automated real-proxy approve/reject and lost-response reconciliation passed; Android approval applied the synthetic `phone.txt` patch. |
| S3 | Deferred | Command actions are not authorized. |
| S4 | Completed | Operator documentation, implementation validation and production rollout are recorded. |

On 2026-11-22 the owner authorized production activation. The selected user
service now runs the CHANGE-015 broker with its private SSH forward; the owner
confirmed pairing and inbox access on Android. Production patch mutation was
not exercised against real workspace data. See the
[rollout record](../verification/artifacts/change-015/production-rollout.md).
