# CHANGE-015 production rollout — 2026-11-22

- The owner authorized production activation. The app built from commit
  `84f6c66e0b1abf76cc2201757d196660629470c7` was staged on the same filesystem,
  with the existing installed runtime dependencies after verifying dependency
  declarations matched. The staged CLI and systemd configuration passed checks.
- The existing `c2c-broker.service` was stopped and restarted once. Its web
  options are in `~/.config/systemd/user/c2c-broker.service.d/c2c-web.conf`.
  The original app is retained at
  `/home/emkej/.local/share/chat-to-codex/.change-015-rollout-MAQiFpv9/original-app`.
  Installation state, launchers and the public tunnel configuration were kept.
- Before activation, a disposable loopback HTTP fixture passed through the
  actual restricted SSH forward and private HTTPS proxy. After activation,
  broker status reported running and authorized; the public MCP URL returned
  HTTP 401 without authentication, and the private manager returned HTTP 200
  with certificate validation. Unauthenticated session and inbox reads returned
  401, a forged Origin returned 403, and private `/mcp` and `/admin` plus public
  web pairing routes returned 404.
- The owner confirmed Android pairing and inbox access. The session store had
  one active session with approximately 30 days remaining and mode 0600. No
  production workspace patch was applied during this rollout; an Android patch
  action had previously passed against isolated synthetic data as documented in
  [local-validation.md](local-validation.md).

## Recovery

If rollback is needed, stop `c2c-broker.service`, preserve the current app,
restore the retained `original-app` to `~/.local/share/chat-to-codex/app`,
remove only the `c2c-web.conf` drop-in, run `systemctl --user daemon-reload`,
and start the unit again. Verify broker health and the public MCP endpoint.
Do not delete installation state, credentials, existing tunnels or unrelated
proxy/DNS configuration. If rollback is later authorized, inspect the current
service and app first: the recorded backup may no longer be the appropriate
version after subsequent upgrades.
