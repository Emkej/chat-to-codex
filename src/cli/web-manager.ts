import type { Command } from "commander";
import { adminFetch } from "../process/daemon.js";
import { observedRuntime, verifyObservedRuntime } from "./inbox-client.js";
import path from "node:path";
import type { WebForwardOptions } from "../web-manager/ssh-forward.js";

export function webManagerOptions(env: NodeJS.ProcessEnv): { origin: string; port: number; forward?: WebForwardOptions } | undefined {
  const origin = env.C2C_WEB_ORIGIN, rawPort = env.C2C_WEB_PORT;
  const target = env.C2C_WEB_SSH_TARGET, remote = env.C2C_WEB_SSH_REMOTE_PORT, identityFile = env.C2C_WEB_SSH_IDENTITY;
  if (!origin && !rawPort && !target && !remote && !identityFile) return undefined;
  if (!origin || !rawPort || !/^[0-9]+$/.test(rawPort) || Number(rawPort) < 1 || Number(rawPort) > 65535) {
    throw new Error("Set both C2C_WEB_ORIGIN and C2C_WEB_PORT to enable the web manager.");
  }
  if (target || remote || identityFile) {
    if (!target || !/^[a-z_][a-z0-9_-]*@[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(target) ||
      !remote || !/^[0-9]+$/.test(remote) || Number(remote) < 1 || Number(remote) > 65535 ||
      !identityFile || !path.isAbsolute(identityFile)) throw new Error("Set all private web SSH forwarding options correctly.");
    return { origin, port: Number(rawPort), forward: { target, remotePort: Number(remote), identityFile } };
  }
  return { origin, port: Number(rawPort) };
}

export function registerWebManagerCommands(program: Command): void {
  const web = program.command("web").description("Manage private web sessions on the running broker");
  for (const action of ["pair", "revoke-all"] as const) {
    web.command(action).description(action === "pair" ? "Issue a one-time web pairing code" : "Revoke all web sessions")
      .action(async () => {
        try {
          const runtime = observedRuntime();
          await verifyObservedRuntime(runtime, AbortSignal.timeout(5000));
          const result = await adminFetch<{ code: string; expiresAt: number }>(runtime, "POST",
            action === "pair" ? "/admin/web-manager/pairing" : "/admin/web-manager/revoke-all", 5000);
          process.stdout.write(action === "pair" ? `Pairing code: ${result.code}\nExpires: ${new Date(result.expiresAt).toISOString()}\n` : "Web sessions revoked.\n");
        } catch {
          process.stderr.write("Web manager is unavailable on the selected running broker.\n");
          process.exitCode = 1;
        }
      });
  }
}
