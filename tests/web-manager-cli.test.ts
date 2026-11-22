import { describe, expect, it } from "vitest";
import { webManagerOptions } from "../src/cli/web-manager.js";
import { startBroker } from "../src/broker/server.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

describe("web manager opt-in configuration", () => {
  it("is disabled by default and requires both an origin and a valid port", () => {
    expect(webManagerOptions({})).toBeUndefined();
    expect(() => webManagerOptions({ C2C_WEB_ORIGIN: "https://manager.test" })).toThrow();
    expect(() => webManagerOptions({ C2C_WEB_ORIGIN: "https://manager.test", C2C_WEB_PORT: "0" })).toThrow();
    expect(webManagerOptions({ C2C_WEB_ORIGIN: "https://manager.test", C2C_WEB_PORT: "1234" })).toEqual({ origin: "https://manager.test", port: 1234 });
    expect(() => webManagerOptions({ C2C_WEB_SSH_TARGET: "web@host" })).toThrow();
    expect(() => webManagerOptions({ C2C_WEB_ORIGIN: "https://manager.test", C2C_WEB_PORT: "1234", C2C_WEB_SSH_TARGET: "web@host" })).toThrow();
    expect(webManagerOptions({ C2C_WEB_ORIGIN: "https://manager.test", C2C_WEB_PORT: "1234", C2C_WEB_SSH_TARGET: "web@100.64.0.9", C2C_WEB_SSH_REMOTE_PORT: "4321", C2C_WEB_SSH_IDENTITY: "/tmp/key" }))
      .toEqual({ origin: "https://manager.test", port: 1234, forward: { target: "web@100.64.0.9", remotePort: 4321, identityFile: "/tmp/key" } });
  });
  it("pairs and revokes against the selected running broker without starting another", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-web-cli-"));
    const broker = await startBroker({ stateDir, port: 0, webManager: { origin: "https://manager.example.test", port: 0 } });
    const run = promisify(execFile), env = { ...process.env, C2C_STATE_DIR: stateDir };
    try {
      const entry = path.resolve("src/cli/index.ts");
      const pair = await run(process.execPath, ["--import", "tsx", entry, "web", "pair"], { env });
      expect(pair.stdout).toMatch(/Pairing code: [A-Z2-9]{4}-[A-Z2-9]{4}/);
      const revoke = await run(process.execPath, ["--import", "tsx", entry, "web", "revoke-all"], { env });
      expect(revoke.stdout).toContain("Web sessions revoked.");
      await broker.close();
      await expect(run(process.execPath, ["--import", "tsx", entry, "web", "pair"], { env })).rejects.toMatchObject({ code: 1 });
    } finally { await broker.close(); fs.rmSync(stateDir, { recursive: true, force: true }); }
  }, 15000);
});
