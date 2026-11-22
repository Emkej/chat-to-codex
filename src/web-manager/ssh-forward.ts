import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

export interface WebForwardOptions {
  target: string;
  remotePort: number;
  identityFile: string;
}

export interface WebForward { stop(): Promise<void> }

/** A single broker-owned, loopback-only SSH reverse forward; never reconnects. */
export function startWebForward(options: WebForwardOptions, localPort: number, onLoss: () => void): Promise<WebForward> {
  const { target, remotePort, identityFile } = options;
  if (!/^[a-z_][a-z0-9_-]*@[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(target) ||
    !Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535 ||
    !Number.isInteger(localPort) || localPort < 1 || localPort > 65535 || !path.isAbsolute(identityFile)) {
    return Promise.reject(new Error("Invalid private web forward configuration."));
  }
  return new Promise((resolve, reject) => {
    // The remote cat exits on stdin EOF, so a broker crash also tears down SSH.
    const child: ChildProcess = spawn("ssh", ["-T", "-v", "-F", "/dev/null",
      "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes", "-o", "StrictHostKeyChecking=yes",
      "-o", "IdentitiesOnly=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15",
      "-o", "ServerAliveCountMax=2", "-i", identityFile,
      "-R", `127.0.0.1:${remotePort}:127.0.0.1:${localPort}`, target, "exec cat >/dev/null"],
    { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
    // A lost SSH process may close its stdin while the broker is shutting down.
    child.stdin?.on("error", () => {});
    let ready = false, stopping = false, finished = false, output = "";
    const timer = setTimeout(() => fail(), 15_000);
    const terminate = async (): Promise<void> => {
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
      await new Promise<void>((done, rejectStop) => {
        let killTimer: NodeJS.Timeout;
        let endTimer: NodeJS.Timeout;
        const complete = () => { clearTimeout(killTimer); clearTimeout(endTimer); done(); };
        child.once("exit", complete);
        child.stdin?.end();
        child.kill("SIGTERM");
        killTimer = setTimeout(() => child.kill("SIGKILL"), 2_000);
        endTimer = setTimeout(() => { child.removeListener("exit", complete); rejectStop(new Error("Private web forward did not stop.")); }, 4_000);
      });
    };
    const fail = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      stopping = true;
      void terminate().then(
        () => reject(new Error("Private web forward could not be established.")),
        () => reject(new Error("Private web forward failed to stop after startup failure.")),
      );
    };
    child.once("error", fail);
    child.once("exit", () => {
      clearTimeout(timer);
      if (!ready) { fail(); return; }
      if (!stopping) onLoss();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (ready || finished) return;
      output = (output + chunk.toString("utf8")).slice(-8192);
      if (!output.includes(`remote forward success for: listen 127.0.0.1:${remotePort}, connect 127.0.0.1:${localPort}`)) return;
      ready = true;
      finished = true;
      clearTimeout(timer);
      resolve({ stop: async () => {
        if (stopping || child.exitCode !== null || child.signalCode !== null) return;
        stopping = true;
        await terminate();
      } });
    });
  });
}
