# CHANGE-017 production rollout

- On 2026-11-22 the owner authorized deploying `da6ba50cb9e81bba9ae5a83559d80e25e71a4429` and one broker restart. After that deployment the installed app reported that revision; `c2c-broker.service` was active and broker status reported running.
- Before deployment, the prior installed revision `b3e054ec4c5c7845c33216f7e847a8a634970736` was an ancestor of the new revision. Its full app remains at `/home/emkej/.local/share/chat-to-codex/.change-017-rollout-da6ba50/live-original` for recovery. The staged build used matching installed runtime dependencies and lockfile.
- Before the restart, the private HTTPS route returned 502 and the local web listener was not listening, while the broker itself reported running. After the restart the listener was bound to `127.0.0.1:34579` and the private HTTPS root returned 200 with certificate verification.
- After deployment the private manifest returned 200 with `application/manifest+json`; the 192 and 512 PNG icons returned 200 with `image/png`. Unauthenticated inbox returned 401, forged Origin returned 403, and private `/mcp` and `/admin` returned 404. Public `/mcp` returned 401 and public `/manifest.webmanifest` returned 404.
- The owner confirmed on 2026-11-22 that Android installation succeeded, the installed app opens without Chrome's address bar and the home-screen icon is correct. The owner then reported that the original design did not match the visual guide, prompting the repair recorded below. No production patch action was submitted during rollout.

## Visual repair deployment

- On 2026-11-22 the owner authorized deploying `830659db1ea7e6f1012e94d3cab9feb201434a88`, including the independent Inbox batch commit `3e29482`, and one broker restart. The installed revision now reports `830659d`; the broker is active, reports running, and the web listener binds `127.0.0.1:34579`.
- The private HTTPS root and manifest returned 200 with successful TLS verification. The served HTML and CSS include the repaired filter and detail layout. Unauthenticated Inbox returned 401 and forged Origin returned 403; private `/mcp` and `/admin` and public `/manifest.webmanifest` returned 404, while public `/mcp` returned 401.
- The immediately previous deployed app (`da6ba50`) is retained at `/home/emkej/.local/share/chat-to-codex/.change-017-rollout-830659d/live-original` for recovery. The earlier pre-CHANGE-017 backup remains retained separately. The owner reviewed the repaired Android appearance, reported it was better, and authorized integration.
