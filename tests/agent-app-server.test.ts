import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { AppServer, AppServerUncertainError } from "../src/agent-requests/app-server.js";

function server(source: string, events: string[] = []): AppServer {
  const child = spawn(process.execPath, ["-e", source], { stdio: ["pipe", "pipe", "pipe"] });
  return new AppServer(child, event => events.push(event.method));
}

describe("App Server stdio transport", () => {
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
