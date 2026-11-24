import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AppServer, AppServerUncertainError } from "../src/agent-requests/app-server.js";

function server(source: string, events: string[] = []): AppServer {
  const child = spawn(process.execPath, ["-e", source], { stdio: ["pipe", "pipe", "pipe"] });
  return new AppServer(child, event => events.push(event.method));
}

describe("App Server stdio transport", () => {
  it.skipIf(process.platform === "win32").each([true, false])("passes only the selected SQLite home when configured: %s", async configured => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-app-server-env-"));
    const keys = ["PATH", "CODEX_HOME", "CODEX_SQLITE_HOME", "C2C_ADMIN_TOKEN", "OPENAI_API_KEY"] as const;
    const before = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    const sqlite = path.join(root, "sqlite"), codexHome = path.join(root, "home");
    fs.writeFileSync(path.join(root, "codex"), `#!${process.execPath}\n` + `
      const rl = require('readline').createInterface({ input: process.stdin });
      rl.on('line', line => {
        const request = JSON.parse(line);
        if (request.id) process.stdout.write(JSON.stringify({id:request.id,result:{
          home:process.env.CODEX_HOME, sqlite:process.env.CODEX_SQLITE_HOME ?? null,
          adminPresent:!!process.env.C2C_ADMIN_TOKEN, apiKeyPresent:!!process.env.OPENAI_API_KEY
        }}) + '\\n');
      });
    `, { mode: 0o700 });
    process.env.PATH = `${root}${path.delimiter}${before.PATH ?? ""}`;
    process.env.CODEX_HOME = codexHome;
    if (configured) process.env.CODEX_SQLITE_HOME = sqlite;
    else delete process.env.CODEX_SQLITE_HOME;
    process.env.C2C_ADMIN_TOKEN = "synthetic-test-only";
    process.env.OPENAI_API_KEY = "synthetic-test-only";
    const client = AppServer.launch();
    try {
      const result = await client.request("inspect", {});
      expect(result).toEqual({ home: codexHome, sqlite: configured ? sqlite : null,
        adminPresent: false, apiKeyPresent: false });
    } finally {
      client.close();
      for (const key of keys) {
        if (before[key] === undefined) delete process.env[key];
        else process.env[key] = before[key];
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("initializes, returns replies, observes notifications and denies server requests", async () => {
    const events: string[] = [];
    const client = server(`
      const rl = require('readline').createInterface({ input: process.stdin });
      const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
      rl.on('line', line => {
        const m = JSON.parse(line);
        if (m.method === 'initialize') send({id:m.id,result:{}});
        if (m.method === 'test') {
          send({method:'thread/status/changed',params:{}});
          send({id:'approval',method:'item/commandExecution/requestApproval',params:{}});
          globalThis.requestId = m.id;
        }
        if (m.id === 'approval') send({id:globalThis.requestId,result:{denied:!!m.error}});
      });
    `, events);
    try {
      await client.initialize();
      await expect(client.request("test", {})).resolves.toEqual({ denied: true });
      expect(events).toEqual(["thread/status/changed"]);
    } finally { client.close(); }
  });

  it("reports an uncertain outcome on timeout and never retries", async () => {
    const client = server(`process.stdin.resume();`);
    try { await expect(client.request("turn/start", {}, 30)).rejects.toBeInstanceOf(AppServerUncertainError); }
    finally { client.close(); }
  });

  it("fails pending requests if the server exits", async () => {
    const client = server(`process.stdin.once('data', () => process.exit(0));`);
    try { await expect(client.request("turn/start", {})).rejects.toBeInstanceOf(AppServerUncertainError); }
    finally { client.close(); }
  });
});
