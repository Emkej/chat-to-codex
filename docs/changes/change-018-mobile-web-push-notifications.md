# CHANGE-018: Mobile Web Push Notifications

- **Status:** Implementation verified — local closeout pending
- **Date:** 2026-11-22
- **Repository:** `chat-to-codex` — existing private Web Manager and broker
- **Related:** CHANGE-014 (desktop inbox/events), CHANGE-015 (private mobile manager), CHANGE-017 (installed mobile PWA), SPEC-002 (patch approvals), SPEC-004 (remote command restriction)
- **Primary target:** Installed Android Chrome PWA; other browsers are not an MVP acceptance gate

## 1. Problem and desired outcome

The installed mobile Web Manager can review patches and approve/reject them, but cannot alert the operator when a new request arrives while the PWA is closed. Windows desktop notifications are a separate surface and do not solve phone delivery.

**Goal:** Optional Android system notifications for newly pending patch or command requests. A notification tap opens/focuses the existing private Inbox. All actions still require the established authenticated review and confirmation flow.

**MVP decision:** Notification clicks open the **Inbox**, not a specific request. The mobile app currently has session-local detail navigation, not an authenticated deep-link contract. Avoid embedding request identifiers in notification storage, URL/history or extra server-side mapping solely for a direct jump. Exact-request deep links can be evaluated later if the Inbox path proves insufficient.

## 2. Verified baseline (2026-11-22)

- CHANGE-017 is implemented and deployed; the owner confirmed installed Android Chrome standalone display and the correct icon. `src/web-manager/app.ts` serves its manifest/icons, but no service worker or push registration API exists.
- Web Manager is a distinct Express listener behind private Headscale/Caddy/SSH HTTPS, using paired sessions, Secure/HttpOnly cookies, strict Host/Origin checks, CSRF, authenticated Inbox and permitted patch actions. Public MCP routing must stay separate.
- `src/web-manager/assets.ts` serves static HTML and vanilla JS; a 10-second completion-driven poll updates the foreground Inbox. Preserve it for authoritative reads; background Web Push is supplemental.
- `src/broker/inbox-events.ts` already emits in-memory `changed` invalidations after write/command store changes; desktop SSE uses them. `src/web-manager/observation.ts` returns one bounded combined Inbox snapshot (exact count, up to 100 entries and explicit overflow). Incomplete observation fails.
- `src/web-manager/sessions.ts` persists owner-only session hashes, has logout/revoke-all and 30-day expiry. No persistent push subscriptions/VAPID keys exist.

## 3. Selected approach and scope

Use standard browser Push API + VAPID with **outbound HTTPS from the existing Node broker to the browser's push service**. No public incoming endpoint is needed, but Chrome's external push service and broker Internet access are dependencies. **Selected server library: `web-push`** for VAPID, encryption and sending. Use native browser APIs for subscriptions, without an additional frontend library. Do not implement Web Push cryptography or a generic subscription framework. No Firebase SDK, paid API or cloud account.

**In scope:** authenticated Notifications toggle and permission states; minimal same-origin service worker; subscription add/remove/status; persistent owner-only VAPID keys and bounded subscriptions; in-process event-driven new-pending detection; generic push delivery; focused verification/docs.

**Out of scope:** extra daemon/database/event platform, independent poller/queue/scheduler, Android native app, offline mode/cache/background sync, mobile History, new command mutation routes, direct notification Approve/Reject, push for completed commands, desktop GUI modifications, public management exposure, request-specific deep links, or guaranteed delivery.

The phone can receive push without Headscale connected, but opening/fetching the Inbox **still requires** the existing private HTTPS connection, broker availability and authenticated session. Push must not wake the WSL distro, broker, SSH forward or Windows app.

## 4. UX and notification behavior

1. Add one compact **Notifications** control to the authenticated Web Manager; avoid a settings page. Default **Off**; show `Off`, `On`, `Blocked`, `Unsupported` and `Unavailable` accurately. No auto-opt-in on pairing or page load.
2. Only the user's direct Enable gesture may request notification permission. Verify `Notification`, `serviceWorker` and `PushManager` support; use `userVisibleOnly: true` plus the authenticated VAPID public key. If blocked, provide browser/Android settings guidance without repeatedly prompting. Never display On until subscription registration succeeds. After reload or re-pairing, compare the browser's actual subscription with the authenticated server registration; permission alone does not mean notifications are enabled. Offer a user-initiated re-registration if the browser still has a subscription but the previous session's registration is gone.
3. Disable removes the current session-bound subscription on the broker and unsubscribes in the browser. Do not falsely show Off if removal fails. On successful logout remove subscriptions for that session; revoke-all removes all. Expired sessions must be ineligible for sends even if cleanup has not run. A locally retained browser subscription after logout/expiry must not cause a false On state or bypass re-pairing.
4. Deliver a generic notification: **C2C Manager — New request to review**, reusing approved PWA icon and a stable notification tag to replace bursts. Never display or transmit request ID, workspace, path, patch body, argv, command output, credentials or other request-specific content.
5. Notification click focuses an existing same-origin app client or opens `/`. No action buttons or implicit mutation. The app performs its normal session/Inbox fetch; already expired or resolved requests may no longer appear. A successful push-service response does **not** prove the notification was shown.

## 5. Event/delivery contract

1. Reuse `InboxEvents.changed` as a local invalidation signal, not a second SSE stream, retained event log or durable queue. Add only a minimal in-process callback to the existing event owner; do not attach a second SSE consumer. Activate observation only when at least one eligible subscription exists.
2. **Register the invalidation listener before** the initial complete, non-overflow `WebObservation.inbox` snapshot; this first snapshot establishes a **silent baseline** after activation/broker restart. Coalesce changes that arrive during each scan and perform a follow-up read before settling; never overlap scans or drop in-flight invalidations. Maintain newly observed pending IDs in process memory only. Activation remains best-effort: a request already captured in the initial silent baseline is not retrospectively notified.
3. Compare complete pending ID sets from consecutive reliable snapshots. Notify for one or more **new** IDs (patch or command), not for modified, already observed, resolved or expired requests. Coalesce near-simultaneous events into one send per device; no notification flood for preexisting requests.
4. Incomplete, failed or overflow snapshots are **not** authoritative absence. Suppress pushes during uncertain state; rebaseline silently after recovery to avoid sending misleading backlogs. A short-lived request may be missed before observation. Broker restart loses in-memory deduplication by design and starts with a silent baseline; no replay of offline alerts.
5. Keep send concurrency and timeouts bounded, outbound notification TTL short (up to five minutes). On `404`/`410` from the push service, remove stale subscriptions. Other failures are sanitized local diagnostics; no unbounded retry loop. Sending must never block the authoritative request lifecycle.
6. Use a payload-free push or the same static generic payload for every request; the service worker shows a visible notification. Never persist Inbox data, create an offline cache, or request an authenticated endpoint from the background worker.

## 6. Security and state

- Persist one stable VAPID keypair and up to **five** active subscription records in the existing owner-only Web Manager state (directory `0700` / files `0600`, atomic writes, bounded sizes). Generate keys on first enable and preserve them across restarts. Only expose the public key to the authenticated client; no private keys or subscriptions in HTML, logs, Git, or public assets. Key rotation requires deliberate re-subscription.
- Bind subscriptions to the **existing server-validated session identity**, not a client-supplied session/user ID. Deduplicate endpoints and remove/ignore records on logout, revoke-all and expiry. Reuse existing WebSessions ownership, without parallel credentials or a second user registry.
- Add narrow authenticated same-origin endpoints for public-key/status, subscribe and unsubscribe. Keep existing Host/Origin, CSRF, cookie, rate-limit and input-size checks. No new routes on the public MCP app. Do not reveal subscription lists to unauthenticated clients.
- Browser-supplied push endpoints are untrusted outbound URLs: explicitly prevent SSRF. For Android Chrome MVP accept only verified Chrome push-service endpoints, with the **actual host and URL shape confirmed by the Android POC before fixing the allowlist** (do not assume only the legacy `/fcm/send/` path). Enforce HTTPS, standard port, no userinfo or redirects, bounded outbound size/time, and reject localhost, private IPs, arbitrary hosts and malformed keys. Broaden provider allowlists only after another target browser is verified.
- Serve only a minimal `/sw.js` from the existing private origin; allow the same-origin worker with a narrow CSP adjustment. Worker handles **push → showNotification** and **notificationclick → open/focus Inbox** only. No `fetch` interception or offline caching. No request data may remain in service-worker storage.
- The push notification is information, **not** proof of a pending request or an authorization grant. Do not relax SPEC-002 approval review, CHANGE-017's confirmed quick Reject, or SPEC-004's ban on mobile command mutation.

## 7. Implementation slices

0. **S0 — Small Android POC (gate before S1):** On the existing installed PWA, exercise a user-initiated native Push API subscription, record the actual Chrome endpoint host/path and confirm the broker can send a single generic notification with `web-push` while the app is closed. Test notification click with the private route available/unavailable. Keep throwaway code/config outside production and do not enable production push until this succeeds; if blocked by device or network constraints, report the blocker rather than implementing speculative fallback infrastructure.
1. **S1 — Browser/subscription:** service worker, notifications control, permission/status flow including reload/re-pairing reconciliation, authenticated registration/unregistration, VAPID key persistence, bounded session-bound state. Fail closed if provider, keys or authenticated private route are unavailable.
2. **S2 — Delivery:** broker-local invalidation listener registered before baseline, coalesced bounded Inbox snapshots, short-TTL generic sends with `web-push`, no queue/polling, cleanup on unsubscribe/expiry/`404`/`410`.
3. **S3 — Verification/docs:** focused broker/route/client tests; repeat real installed Android Chrome background push and notification-click smoke using production integration; update operator guidance for permissions, transport and Headscale dependency.

**R1 — Subscription reconciliation repair:** Before S3 deployment, reconcile the complete browser subscription and VAPID key with the current session, support explicit re-registration after key replacement, and prevent an old session's disable operation from changing a new session's subscription.

Implementation belongs only to `chat-to-codex`. Do not modify `chat-to-codex-gui`, unrelated project code or public infrastructure. Commit/push/deploy are separate steps.

## 8. Acceptance criteria

| ID | Requirement / evidence |
| --- | --- |
| A1 | S0 confirms a real Android subscription endpoint and a `web-push` test delivery with PWA closed, before committing to the provider allowlist. Production opt-in is explicit, without auto-prompt; permission denied/blocked/unsupported/server-unavailable states are accurate. |
| A2 | With PWA closed and broker running, one new pending patch or command produces a generic visible Android notification; tap opens/focuses private Inbox and never dispatches an action. |
| A3 | Listener registration precedes the initial snapshot; invalidations arriving during a read cause a follow-up scan. Startup baseline, repeat invalidations, pending updates, bursts, restart and recovery do not create duplicates or historical backlog alerts. Incomplete/overflow scans fail closed. |
| A4 | Disable, logout, session expiry, revoke-all and invalid provider subscriptions stop eligible sends. Reload/re-pairing reconciles browser and session-bound server subscription state; no false On state or independent device-auth model. |
| A5 | Unauthenticated or forged requests fail Host/Origin/CSRF/session checks. SSRF inputs and malformed subscriptions are rejected; no public MCP route exposes push registration or sensitive data. |
| A6 | Worker is notification-only with no authenticated fetch, cache, offline patch data or mutation; existing PWA installation, strict CSP and no-store responses continue working. |
| A7 | Provider/broker/Headscale outage is best-effort, bounded and safe; no service wake, unbounded retries, second polling path or false delivery guarantee. |
| A8 | Focused tests and build pass; real Android smoke covers closed-app delivery, click-to-Inbox, opt-out, session revocation, private network unavailable and no regression in manual Approve/Reject behavior. |

## 9. Documentation and references

When implemented, update only existing Web Manager operator/security instructions covering notification permission, disable/revoke, private Inbox access, external push-service dependency, and VAPID-key backup/rotation. This CHANGE defines the notification addition; CHANGE-015/017 and SPEC-002/004 retain their existing authorization contracts.

Primary references:
- [MDN — PushManager.subscribe()](https://developer.mozilla.org/en-US/docs/Web/API/PushManager/subscribe)
- [web.dev — Push notifications overview](https://web.dev/articles/push-notifications-overview)
- [web.dev — Web Push protocol](https://web.dev/articles/push-notifications-web-push-protocol)

**Delivery state:** S0, S1, S2, R1 and S3 were verified on 2026-11-22. See [Android POC](../verification/artifacts/change-018/android-poc.md), [S1 validation](../verification/artifacts/change-018/s1-validation.md), [S2 validation](../verification/artifacts/change-018/s2-validation.md), [R1 validation](../verification/artifacts/change-018/r1-validation.md) and [Android integration smoke](../verification/artifacts/change-018/s3-android-smoke.md). The candidate was tested temporarily and the previous production app restored; production push is not currently deployed. Local documentation and Git closeout remain.
