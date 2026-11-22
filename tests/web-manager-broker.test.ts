import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { startBroker } from "../src/broker/server.js";
import * as listener from "../src/web-manager/listener.js";
import { loadInstallationIfExists } from "../src/workspaces/installation.js";
import { readRuntimeState } from "../src/bridge/runtime.js";
import { createWebManagerApp } from "../src/web-manager/app.js";
import { WebSessions } from "../src/web-manager/sessions.js";
import { WebObservation } from "../src/web-manager/observation.js";
import { WebPatchActions } from "../src/web-manager/actions.js";
import * as forward from "../src/web-manager/ssh-forward.js";
import { sendNotification } from "web-push";

vi.mock("web-push", () => ({ sendNotification: vi.fn(async () => ({ statusCode: 201 })) }));

function web(port: number, route: string, options: { method?: string; cookie?: string; body?: string } = {}) {
  return new Promise<{ status: number; body: string; cookie: string }>((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port, path: route, method: options.method ?? "GET", headers: {
      host: "manager.example.test", ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.method === "POST" ? { origin: "https://manager.example.test", "x-c2c-csrf": "1", "content-type": "application/json" } : {}),
    } }, response => {
      let body = ""; response.setEncoding("utf8"); response.on("data", chunk => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode!, body, cookie: response.headers["set-cookie"]?.[0] ?? "" }));
    });
    request.on("error", reject); request.end(options.body);
  });
}

describe("broker web listener lifecycle", () => {
  it("sends a generic push after an authenticated subscription and new request", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-push-broker-"));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-push-target-"));
    const observe = vi.spyOn(WebObservation.prototype, "inbox");
    const broker = await startBroker({ stateDir, port: 0, persistRuntime: false, webManager: { origin: "https://manager.example.test", port: 0 } });
    try {
      fs.writeFileSync(path.join(root, "file.txt"), "before\n");
      const workspaceId = broker.registry.register({ root }).id;
      const admin = await fetch(`${broker.localBaseUrl()}/admin/web-manager/pairing`, { method: "POST", headers: { authorization: `Bearer ${broker.adminToken}` } });
      const { code } = await admin.json();
      const session = await web(broker.webManagerPort!, "/session/pair", { method: "POST", body: JSON.stringify({ code }) });
      expect((await web(broker.webManagerPort!, "/push/key", { method: "POST", cookie: session.cookie, body: "{}" })).status).toBe(200);
      const key = createECDH("prime256v1"); key.generateKeys();
      const sub = { endpoint: "https://fcm.googleapis.com/fcm/send/test", keys: { p256dh: key.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } };
      expect((await web(broker.webManagerPort!, "/push/subscribe", { method: "POST", cookie: session.cookie, body: JSON.stringify(sub) })).status).toBe(204);
      await vi.waitFor(() => expect(observe).toHaveBeenCalled());
      await observe.mock.results[0].value;
      await broker.writeRequests!.createManualRequest({ workspaceId, patch: "--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-before\n+after\n" });
      await vi.waitFor(() => expect(sendNotification).toHaveBeenCalledOnce());
      expect(vi.mocked(sendNotification).mock.calls[0][1]).toBeUndefined();
    } finally { await broker.close(); observe.mockRestore(); vi.mocked(sendNotification).mockClear(); fs.rmSync(stateDir, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("mounts patch actions only with the configured private forward and delegates to the broker", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-web-wired-state-"));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-web-wired-target-"));
    const spy = vi.spyOn(forward, "startWebForward").mockResolvedValue({ stop: async () => {} });
    const broker = await startBroker({ stateDir, port: 0, persistRuntime: false, webManager: {
      origin: "https://manager.example.test", port: 0, forward: { target: "web@host", remotePort: 34582, identityFile: "/tmp/key" },
    } });
    try {
      fs.writeFileSync(path.join(root, "file.txt"), "before\n");
      const workspaceId = broker.registry.register({ root }).id;
      const request = await broker.writeRequests!.createManualRequest({ workspaceId, patch: "--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-before\n+after\n" });
      const admin = await fetch(`${broker.localBaseUrl()}/admin/web-manager/pairing`, { method: "POST", headers: { authorization: `Bearer ${broker.adminToken}` } });
      const { code } = await admin.json();
      const session = await web(broker.webManagerPort!, "/session/pair", { method: "POST", body: JSON.stringify({ code }) });
      expect(JSON.parse((await web(broker.webManagerPort!, "/session", { cookie: session.cookie })).body)).toEqual({ patch_actions: true });
      const route = `/patch/${request.id}/approve`, body = JSON.stringify({ attempt_id: randomUUID() });
      expect((await web(broker.webManagerPort!, route, { method: "POST", body })).status).toBe(401);
      expect((await web(broker.webManagerPort!, route, { method: "POST", cookie: session.cookie, body })).status).toBe(200);
      expect((await web(broker.webManagerPort!, route, { method: "POST", cookie: session.cookie, body })).status).toBe(409);
      expect((await broker.writeRequests!.observeRequest(request.id, workspaceId)).status).toBe("applied");
      expect(fs.readFileSync(path.join(root, "file.txt"), "utf8")).toBe("after\n");
    } finally { await broker.close(); spy.mockRestore(); fs.rmSync(stateDir, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("does not publish runtime or readiness while SSH forwarding is starting", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-web-forward-pending-"));
    const reservation = net.createServer();
    await new Promise<void>(resolve => reservation.listen(0, "127.0.0.1", resolve));
    const port = (reservation.address() as { port: number }).port;
    await new Promise<void>(resolve => reservation.close(() => resolve()));
    let reached!: () => void, rejectForward!: (error: Error) => void;
    const starting = new Promise<void>(resolve => { reached = resolve; });
    const spy = vi.spyOn(forward, "startWebForward").mockImplementation(() => {
      reached();
      return new Promise((_resolve, reject) => { rejectForward = reject; });
    });
    const result = startBroker({ stateDir, port, webManager: {
      origin: "https://manager.example.test", port: 0, forward: { target: "web@host", remotePort: 34582, identityFile: "/tmp/key" },
    } }).then(() => "started", () => "failed");
    try {
      await starting;
      const identity = loadInstallationIfExists(stateDir)!;
      expect(readRuntimeState(identity.installationId, stateDir)).toBeNull();
      expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(503);
      expect((await fetch(`http://127.0.0.1:${port}/admin/info`)).status).toBe(503);
      rejectForward(new Error("synthetic failure"));
      expect(await result).toBe("failed");
      await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow();
    } finally { rejectForward?.(new Error("cleanup")); await result; spy.mockRestore(); fs.rmSync(stateDir, { recursive: true, force: true }); }
  });
  it("closes the web listener when its forward is lost", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-web-forward-"));
    let lose!: () => void;
    const stop = vi.fn(async () => {});
    const spy = vi.spyOn(forward, "startWebForward").mockImplementation(async (_options, _port, onLoss) => { lose = onLoss; return { stop }; });
    const broker = await startBroker({ stateDir, port: 0, persistRuntime: false, webManager: {
      origin: "https://manager.example.test", port: 0, forward: { target: "web@host", remotePort: 34582, identityFile: "/tmp/key" },
    } });
    const port = broker.webManagerPort!;
    try {
      expect((await web(port, "/session")).status).toBe(401);
      lose();
      await vi.waitFor(async () => { await expect(web(port, "/session")).rejects.toThrow(); });
    } finally { await broker.close(); spy.mockRestore(); fs.rmSync(stateDir, { recursive: true, force: true }); }
    expect(stop).toHaveBeenCalledOnce();
  });

  it("closes both listeners when the forward cannot start", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-web-forward-fail-"));
    const spy = vi.spyOn(forward, "startWebForward").mockRejectedValue(new Error("forward failed"));
    try {
      await expect(startBroker({ stateDir, port: 0, persistRuntime: false, webManager: {
        origin: "https://manager.example.test", port: 0, forward: { target: "web@host", remotePort: 34582, identityFile: "/tmp/key" },
      } })).rejects.toThrow("forward failed");
      const replacement = await startBroker({ stateDir, port: 0, persistRuntime: false });
      await replacement.close();
    } finally { spy.mockRestore(); fs.rmSync(stateDir, { recursive: true, force: true }); }
  });
  it("fails startup if the forward is lost immediately after it connects", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-web-forward-immediate-"));
    const stop = vi.fn(async () => {});
    const spy = vi.spyOn(forward, "startWebForward").mockImplementation(async (_options, _port, onLoss) => { onLoss(); return { stop }; });
    try {
      await expect(startBroker({ stateDir, port: 0, persistRuntime: false, webManager: {
        origin: "https://manager.example.test", port: 0, forward: { target: "web@host", remotePort: 34582, identityFile: "/tmp/key" },
      } })).rejects.toThrow("lost during startup");
      expect(stop).toHaveBeenCalledOnce();
    } finally { spy.mockRestore(); fs.rmSync(stateDir, { recursive: true, force: true }); }
  });
  it("reviews and applies an exact patch through an isolated action-enabled handler", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-web-action-state-"));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-web-action-target-"));
    const broker = await startBroker({ stateDir, port: 0, persistRuntime: false });
    const sessions = new WebSessions(stateDir);
    const app = createWebManagerApp("https://manager.example.test", sessions,
      new WebObservation(broker.writeRequests!, broker.commandRequests!), new WebPatchActions(broker.writeRequests!));
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      fs.writeFileSync(path.join(root, "file.txt"), "before\n");
      const workspaceId = broker.registry.register({ root }).id;
      const diff = "--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-before\n+after\n";
      const request = await broker.writeRequests!.createManualRequest({ workspaceId, patch: diff });
      const session = await web(port, "/session/pair", { method: "POST", body: JSON.stringify({ code: sessions.createPairing().code }) });
      expect(session.status).toBe(204);
      expect(JSON.parse((await web(port, `/inbox/${request.id}`, { cookie: session.cookie })).body)).toMatchObject({ request_id: request.id, workspace_id: workspaceId, status: "pending", diff });
      const route = `/patch/${request.id}/approve`, body = JSON.stringify({ attempt_id: randomUUID() });
      const result = await web(port, route, { method: "POST", cookie: session.cookie, body });
      expect(result.status).toBe(200);
      expect(JSON.parse(result.body)).toMatchObject({ request_id: request.id, status: "applied" });
      expect((await web(port, route, { method: "POST", cookie: session.cookie, body })).status).toBe(409);
      expect(JSON.parse((await web(port, `/inbox/${request.id}?receipt=true`, { cookie: session.cookie })).body)).toMatchObject({ request_id: request.id, status: "applied" });
      expect((await broker.writeRequests!.observeRequest(request.id, workspaceId)).status).toBe("applied");
      expect(fs.readFileSync(path.join(root, "file.txt"), "utf8")).toBe("after\n");
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      await broker.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it("isolates the configured listener and closes it with the broker", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-web-broker-"));
    const broker = await startBroker({ stateDir, port: 0, persistRuntime: false, webManager: { origin: "https://manager.example.test", port: 0 } });
    const webPort = broker.webManagerPort!;
    try {
      expect((await fetch(`${broker.localBaseUrl()}/session`)).status).toBe(404);
      expect((await fetch(`${broker.localBaseUrl()}/session/pair`, { method: "POST" })).status).toBe(404);
      expect((await fetch(`${broker.localBaseUrl()}/push/subscribe`, { method: "POST" })).status).toBe(404);
      expect((await fetch(`${broker.localBaseUrl()}/sw.js`)).status).toBe(404);
      expect((await fetch(`${broker.localBaseUrl()}/patch/wr_000000000000000000000000/approve`, { method: "POST" })).status).toBe(404);
      expect((await fetch(`${broker.localBaseUrl()}/admin/web-manager/pairing`, { method: "POST" })).status).toBe(404);
      const paired = await fetch(`${broker.localBaseUrl()}/admin/web-manager/pairing`, {
        method: "POST", headers: { authorization: `Bearer ${broker.adminToken}` },
      });
      expect(paired.status).toBe(200);
      const { code } = await paired.json();
      expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      expect((await web(webPort, "/inbox")).status).toBe(401);
      const session = await web(webPort, "/session/pair", { method: "POST", body: JSON.stringify({ code }) });
      expect(session.status).toBe(204);
      const inbox = await web(webPort, "/inbox", { cookie: session.cookie });
      expect(JSON.parse(inbox.body)).toMatchObject({ state: "ok", total_pending: 0, overflow: false });
      expect((await web(webPort, "/admin/info", { cookie: session.cookie })).status).toBe(404);
      expect((await web(webPort, "/mcp", { cookie: session.cookie })).status).toBe(404);
      expect((await web(webPort, "/oauth/authorize", { cookie: session.cookie })).status).toBe(404);
      expect((await web(webPort, "/.well-known/oauth-authorization-server", { cookie: session.cookie })).status).toBe(404);
      expect((await web(webPort, "/patch/wr_000000000000000000000000/approve", { method: "POST", cookie: session.cookie, body: "{}" })).status).toBe(404);
      expect((await web(webPort, "/inbox/cr_000000000000000000000000/approve", { method: "POST", cookie: session.cookie, body: "{}" })).status).toBe(404);
    } finally {
      await broker.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
    await expect(fetch(`http://127.0.0.1:${webPort}/session`)).rejects.toThrow();
  });

  it("releases the broker and writer lease if the web port is occupied", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-web-broker-"));
    const occupied = net.createServer();
    await new Promise<void>((resolve) => occupied.listen(0, "127.0.0.1", resolve));
    const port = (occupied.address() as { port: number }).port;
    try {
      await expect(startBroker({ stateDir, port: 0, persistRuntime: false, webManager: { origin: "https://manager.example.test", port } })).rejects.toMatchObject({ code: "EADDRINUSE" });
      const broker = await startBroker({ stateDir, port: 0, persistRuntime: false });
      expect(broker.webManagerPort).toBeUndefined();
      await broker.close();
    } finally {
      await new Promise<void>((resolve) => occupied.close(() => resolve()));
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
  it("preserves and revokes a session across a normal broker restart", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-web-broker-"));
    const options = { stateDir, port: 0, persistRuntime: false, webManager: { origin: "https://manager.example.test", port: 0 } };
    let broker = await startBroker(options);
    try {
      const pair = await fetch(`${broker.localBaseUrl()}/admin/web-manager/pairing`, { method: "POST", headers: { authorization: `Bearer ${broker.adminToken}` } });
      const { code } = await pair.json();
      const session = await web(broker.webManagerPort!, "/session/pair", { method: "POST", body: JSON.stringify({ code }) });
      await broker.close();
      broker = await startBroker(options);
      expect((await web(broker.webManagerPort!, "/session", { cookie: session.cookie })).status).toBe(200);
      fs.writeFileSync(path.join(stateDir, "web-manager", "push.json"), "invalid", { mode: 0o600 });
      const revoked = await fetch(`${broker.localBaseUrl()}/admin/web-manager/revoke-all`, { method: "POST", headers: { authorization: `Bearer ${broker.adminToken}` } });
      expect(revoked.status).toBe(204);
      expect((await web(broker.webManagerPort!, "/session", { cookie: session.cookie })).status).toBe(401);
    } finally { await broker.close(); fs.rmSync(stateDir, { recursive: true, force: true }); }
  });
  it("closes active subscribers if management startup fails", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-web-startup-"));
    let fail!: (error: Error) => void;
    let starting!: () => void;
    const reached = new Promise<void>(resolve => { starting = resolve; });
    const spy = vi.spyOn(listener, "listenWebManager").mockImplementation(() => {
      starting();
      return new Promise((_resolve, reject) => { fail = reject; });
    });
    const result = startBroker({ stateDir, port: 0, webManager: { origin: "https://manager.example.test", port: 0 } }).then(() => "started", () => "failed");
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      await reached;
      const identity = loadInstallationIfExists(stateDir)!;
      const runtime = readRuntimeState(identity.installationId, stateDir)!;
      const stream = await fetch(`http://127.0.0.1:${runtime.port}/admin/inbox-events`, { headers: { authorization: `Bearer ${runtime.adminToken}` } });
      expect(stream.status).toBe(200);
      reader = stream.body!.getReader();
      fail(new Error("synthetic listener failure"));
      expect(await Promise.race([result, new Promise<string>(resolve => setTimeout(() => resolve("timed out"), 500))])).toBe("failed");
    } finally {
      await reader?.cancel().catch(() => {});
      await result;
      spy.mockRestore();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
