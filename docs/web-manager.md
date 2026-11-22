# Private web manager

CHANGE-015 is active in the production installation through the approved mini PC
route. Android pairing and inbox access were confirmed on 2026-11-22; patch
approval was verified separately using an isolated broker. This document does
not configure a proxy.

For a disposable local broker fixture, set both `C2C_WEB_ORIGIN` to the exact
intended HTTPS origin and `C2C_WEB_PORT` to a free TCP port before starting that
broker. The management listener binds only `127.0.0.1`; it is a separate app
from the public MCP and local admin routes. The configured origin requires
HTTPS even though the local listener itself speaks HTTP to the private proxy.
The proxy must preserve the allowed Host and must not forward `Forwarded`,
`X-Forwarded-Host`, `X-Forwarded-Proto`, forwarded-user or Cloudflare identity
headers to this handler. Network ACLs and TLS termination remain separate
requirements and must be verified in the real deployment.

With the correct broker already running, `c2c web pair` issues a one-time code
and `c2c web revoke-all` invalidates all web sessions and any active pairing
code. Neither command starts or recovers a broker. Web sessions use a separate
Secure, HttpOnly, SameSite cookie and persist only secret hashes in owner-only
C2C state. New sessions expire 30 days after pairing; existing sessions retain
their original expiry. The browser's logout invalidates its current session. To
disable the listener, stop the broker through its normal lifecycle, remove all
web variables from its startup environment, and start it again; a proxy must
also be disabled or disconnected separately. For this installation, remove the
web drop-in described below and reload systemd before restarting the unit.

The broker mounts individual patch approve/reject routes only when the private
SSH forward is configured and the write service is available. A listener without
that forward remains read-only. The real private route was checked with an
isolated broker and is active for the selected production broker.
Web command actions are outside this change. Inbox and detail requests use the
existing broker-owned services, return an explicit unavailable state on
incomplete reads, and do not start a stopped broker. See
[CHANGE-015](changes/change-015-mobile-web-manager.md) for the remaining gates.

The accepted private route uses the existing mini PC Caddy and a broker-owned SSH
reverse forward. For an isolated fixture, set all three of `C2C_WEB_SSH_TARGET`
(`user@host`), `C2C_WEB_SSH_REMOTE_PORT` and `C2C_WEB_SSH_IDENTITY` (absolute
private-key path), in addition to the web origin and port. SSH must already have
a verified host key and a restricted identity authorized for the remote loopback
port. Startup fails if forwarding cannot be established; losing the forward
closes the web listener without reconnecting. These variables do not configure
Caddy, DNS or the SSH identity and do not establish production acceptance.

For this installation the user unit `c2c-broker.service` loads the web options
from `~/.config/systemd/user/c2c-broker.service.d/c2c-web.conf`. Its launcher
`~/.local/share/chat-to-codex/bin/c2c-entry` selects the production C2C home;
use `c2c-entry web pair` or `c2c-entry web revoke-all` via that full path when
the shell is not already configured for that installation. See the
[production rollout record](verification/artifacts/change-015/production-rollout.md)
for the preserved prior app and recovery steps.

Approve requires the complete loaded and validated patch diff and an explicit
confirmation. A pending patch may also be rejected from the Inbox without
opening its diff; that confirmation identifies the request and target and
warns that the diff was not reviewed. The existing write service rechecks the
request and remains authoritative. If an
action response is lost, the manager reports an unknown outcome and reads the
same request's receipt; it does not automatically submit the action again.
Do not treat a pending observation as proof that an earlier dispatch did not
occur. If the forward is lost, inspect the broker and network before deliberately
restarting the broker; the browser does not start or recover it.

The manager provides a same-origin web app manifest and icons for installation
from a supported browser on the private HTTPS origin. Installation and standalone
launch depend on the browser and device; the manager also works as a normal web
page. The notification-only service worker has no offline request storage. The owner
confirmed installation, standalone launch and the intended icon in Android
Chrome; see the [rollout record](verification/artifacts/change-017/production-rollout.md).

## Optional mobile notifications

The CHANGE-018 implementation passed a temporary Android integration smoke but
is not currently deployed in the production installation. Once deployed, use
**Notifications: Off** in the authenticated manager to opt in. The browser asks
for notification permission only after that action. A blocked state requires
changing the browser or Android notification settings. The control reconciles
the browser subscription with the current paired session; after re-pairing,
tap it to register again if prompted. Use the control to disable notifications;
logout, session expiry and `c2c web revoke-all` also prevent delivery for revoked
sessions. At most five subscriptions can be active.

Messages contain only a generic new-request notice. Tapping one opens the
Inbox; it does not approve or reject anything. Push uses outbound HTTPS to
Chrome's FCM service and is best effort: the broker must already be running,
and delivery or display is not guaranteed. The notification can arrive while
Headscale is disconnected, but opening the private Inbox still requires its
private network route and an authenticated session. Push does not start the
broker or restore the SSH forward.

The broker stores VAPID keys and subscription metadata in the owner-only
`web-manager/push.json` under its existing state directory. Include this file
in protected backups when preserving subscriptions; do not publish it or share
its contents. Deliberate key replacement invalidates prior subscriptions, so
users must opt in again. Do not edit the file while the broker is running.
