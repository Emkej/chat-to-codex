# ADR: Private web access through the existing mini PC

Status: Accepted by user, 2026-11-22. Applies to CHANGE-015. Private infrastructure and isolated access have been verified; production broker rollout remains pending.

## Context

The Headscale network has no usable Tailscale Serve certificate configuration. The mini PC already runs Caddy with Cloudflare DNS-01 and a zone-scoped credential, and AdGuard provides private DNS rewrites. The broker's web listener is restricted to WSL loopback. Existing Headscale wildcard policies allow a broader set of peers than the owner-approved web-manager audience, and the Windows Tailscale interface's firewall profile is disabled.

## Decision

Use the existing mini PC Caddy for the private HTTPS endpoint and a narrowly scoped SSH reverse forward from the broker host to a loopback-only mini PC port. The broker owns the forward as part of its configured web listener lifecycle: a failed startup fails closed, a lost forward disables the web listener, and broker shutdown closes it. The SSH session keeps stdin open to a forced `/bin/cat` on the mini PC, which exits on broker death and closes the forwarding connection; this behavior must be verified with the deployed account. Do not introduce a separate management daemon, automatic restart loop or web-triggered broker startup. Use a dedicated SSH identity constrained to the required remote loopback forwarding and verified host keys; the concrete SSH account/key restrictions must be reviewed before deployment.

Keep the public C2C MCP origin and its DNS untouched. Use a distinct hostname, private DNS rewrite, HTTPS, Caddy source allowlist for the owner's devices and existing administrators, and the separate web session and CSRF protections. The proxy must not trust forwarded identity headers and must strip headers rejected by the broker. Verify that its site is not exposed on the existing public wildcard listener. No patch action is enabled before CHANGE-015 S0/S1 acceptance.

## Consequences

The web manager depends on the mini PC and SSH connectivity while the broker runs. A lost connection makes web access unavailable until the broker is deliberately restarted. Existing Caddy certificate renewal and DNS access are reused; changes to that shared service require configuration validation and rollback. Android read-only access, the allowlist and scoped public-isolation checks passed; renewal for the new hostname over time and final action acceptance remain to be verified.
