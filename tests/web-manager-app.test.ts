import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import http from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createWebManagerApp } from "../src/web-manager/app.js";
import { WebSessions } from "../src/web-manager/sessions.js";
import type { WebPatchActions } from "../src/web-manager/actions.js";
import { WebPushStore } from "../src/web-manager/push-store.js";
import { createECDH, randomBytes } from "node:crypto";

const origin = "https://manager.example.test";
let server: Server, base: string, dir: string, sessions: WebSessions;
beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-web-app-"));
  sessions = new WebSessions(dir);
  server = createWebManagerApp(origin, sessions).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(dir, { recursive: true, force: true });
});
const call = (route: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) =>
  new Promise<{ status: number; body: Buffer; headers: { get(name: string): string | null } }>((resolve, reject) => {
    const request = http.request(base + route, {
      method: init.method ?? "GET", headers: { host: "manager.example.test", ...init.headers },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(Buffer.from(chunk)));
      response.on("end", () => resolve({ status: response.statusCode!, body: Buffer.concat(chunks), headers: {
        get: (name) => { const value = response.headers[name.toLowerCase()]; return Array.isArray(value) ? value[0] : value ?? null; },
      } }));
    });
    request.on("error", reject);
    request.end(init.body);
  });

describe("isolated management handler", () => {
  it("serves only static install metadata and correctly sized icons before pairing", async () => {
    const manifest = await call("/manifest.webmanifest");
    expect(manifest.status).toBe(200);
    expect(manifest.headers.get("content-type")).toContain("application/manifest+json");
    expect(manifest.headers.get("cache-control")).toBe("no-store");
    expect(JSON.parse(manifest.body.toString())).toMatchObject({ name: "C2C Manager", short_name: "C2C", id: "/", start_url: "/", scope: "/", display: "standalone" });
    for (const size of [192, 512]) {
      const icon = await call(`/icon-${size}.png`);
      expect(icon.headers.get("content-type")).toContain("image/png");
      expect(icon.body.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      expect(icon.body.readUInt32BE(16)).toBe(size);
      expect(icon.body.readUInt32BE(20)).toBe(size);
    }
    expect((await call("/manifest.webmanifest", { headers: { host: "evil.test" } })).status).toBe(403);
    expect((await call("/service-worker.js")).status).toBe(404);
    const worker = await call("/sw.js");
    expect(worker.status).toBe(200);
    expect(worker.headers.get("content-type")).toContain("javascript");
    expect(worker.headers.get("content-security-policy")).toContain("worker-src 'self'");
    expect(worker.body.toString()).not.toContain("addEventListener(\"fetch\"");
    expect((await call("/inbox")).status).toBe(401);
  });
  it("requires HTTPS origin configuration", () => {
    expect(() => createWebManagerApp("http://manager.example.test", sessions)).toThrow();
  });
  it("denies forged host, origin, identity and CSRF", async () => {
    expect((await call("/session", { headers: { host: "evil.test" } })).status).toBe(403);
    expect((await call("/session", { headers: { origin: "https://evil.test" } })).status).toBe(403);
    expect((await call("/session", { headers: { "x-forwarded-user": "admin" } })).status).toBe(403);
    expect((await call("/session", { headers: { "x-forwarded-host": "evil.test" } })).status).toBe(403);
    expect((await call("/session/pair", { method: "POST" })).status).toBe(403);
    expect((await call("/session")).status).toBe(401);
    expect((await call("/admin/write-requests")).status).toBe(404);
    expect((await call("/mcp")).status).toBe(404);
  });
  it("pairs once and invalidates the secure cookie on logout", async () => {
    const code = sessions.createPairing().code;
    const headers = { origin, "x-c2c-csrf": "1", "content-type": "application/json" };
    const paired = await call("/session/pair", { method: "POST", headers, body: JSON.stringify({ code }) });
    expect(paired.status).toBe(204);
    const cookie = paired.headers.get("set-cookie")!;
    expect(cookie).toMatch(/HttpOnly/); expect(cookie).toMatch(/Secure/); expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).toMatch(/Max-Age=2592000(?:;|$)/);
    expect((await call("/session", { headers: { cookie } })).status).toBe(200);
    expect((await call("/session/pair", { method: "POST", headers, body: JSON.stringify({ code }) })).status).toBe(401);
    expect((await call("/session/logout", { method: "POST", headers: { ...headers, cookie } })).status).toBe(204);
    expect((await call("/session", { headers: { cookie } })).status).toBe(401);
  });
  it("protects the dormant patch route with session, origin and CSRF checks", async () => {
    const dispatch = vi.fn(async (id: string) => ({ request_id: id, status: "applied" }));
    const alternate = createWebManagerApp(origin, sessions, undefined, { dispatch } as unknown as WebPatchActions).listen(0, "127.0.0.1");
    await new Promise<void>(resolve => alternate.once("listening", resolve));
    const saved = base;
    base = `http://127.0.0.1:${(alternate.address() as { port: number }).port}`;
    try {
      const id = "wr_" + "a".repeat(24), route = `/patch/${id}/approve`;
      const csrf = { origin, "x-c2c-csrf": "1", "content-type": "application/json" };
      expect((await call(route, { method: "POST", headers: csrf, body: "{}" })).status).toBe(401);
      const secret = sessions.pair(sessions.createPairing().code)!;
      const cookie = `c2c_web_session=${secret}`;
      expect((await call(route, { method: "POST", headers: { cookie }, body: "{}" })).status).toBe(403);
      expect((await call(route, { method: "POST", headers: { ...csrf, cookie }, body: JSON.stringify({ attempt_id: "123e4567-e89b-42d3-a456-426614174000" }) })).status).toBe(200);
      expect(dispatch).toHaveBeenCalledOnce();
      expect((await call(`/patch/cr_${"a".repeat(24)}/approve`, { method: "POST", headers: { ...csrf, cookie }, body: "{}" })).status).toBe(400);
      expect(dispatch).toHaveBeenCalledOnce();
    } finally { base = saved; await new Promise<void>(resolve => alternate.close(() => resolve())); }
  });
  it("binds push registration to authenticated sessions and clears it on logout", async () => {
    const push = new WebPushStore(dir);
    const alternate = createWebManagerApp(origin, sessions, undefined, undefined, push).listen(0, "127.0.0.1");
    await new Promise<void>(resolve => alternate.once("listening", resolve));
    const saved = base; base = `http://127.0.0.1:${(alternate.address() as { port: number }).port}`;
    try {
      const headers = { origin, "x-c2c-csrf": "1", "content-type": "application/json" };
      expect((await call("/push/key", { method: "POST", headers, body: "{}" })).status).toBe(401);
      const secret = sessions.pair(sessions.createPairing().code)!;
      const identity = sessions.identity(secret)!;
      const cookie = `c2c_web_session=${secret}`, auth = { ...headers, cookie };
      expect((await call("/push/key", { method: "POST", headers: { cookie }, body: "{}" })).status).toBe(403);
      expect((await call("/push/key", { method: "POST", headers: auth, body: "{}" })).status).toBe(200);
      const ecdh = createECDH("prime256v1"); ecdh.generateKeys();
      const subscription = { endpoint: "https://fcm.googleapis.com/fcm/send/test", keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } };
      expect((await call("/push/subscribe", { method: "POST", headers: auth, body: JSON.stringify(subscription) })).status).toBe(204);
      const status = await call("/push/status", { method: "POST", headers: auth, body: JSON.stringify({ subscription }) });
      expect(JSON.parse(status.body.toString())).toEqual({ registered: true, publicKey: push.existingPublicKey() });
      const changed = { ...subscription, keys: { ...subscription.keys, auth: randomBytes(16).toString("base64url") } };
      const mismatch = await call("/push/status", { method: "POST", headers: auth, body: JSON.stringify({ subscription: changed }) });
      expect(JSON.parse(mismatch.body.toString()).registered).toBe(false);
      expect((await call("/session/logout", { method: "POST", headers: auth })).status).toBe(204);
      expect(push.has(identity, subscription.endpoint)).toBe(false);
      expect((await call("/push/status", { method: "POST", headers: auth, body: JSON.stringify({ subscription }) })).status).toBe(401);
    } finally { base = saved; await new Promise<void>(resolve => alternate.close(() => resolve())); }
  });
  it("revokes the session even if push state is corrupt", async () => {
    const push = new WebPushStore(dir);
    const alternate = createWebManagerApp(origin, sessions, undefined, undefined, push).listen(0, "127.0.0.1");
    await new Promise<void>(resolve => alternate.once("listening", resolve));
    const saved = base; base = `http://127.0.0.1:${(alternate.address() as { port: number }).port}`;
    try {
      push.publicKey();
      const secret = sessions.pair(sessions.createPairing().code)!;
      fs.writeFileSync(path.join(dir, "web-manager", "push.json"), "invalid");
      const response = await call("/session/logout", { method: "POST", headers: { origin, "x-c2c-csrf": "1", "content-type": "application/json", cookie: `c2c_web_session=${secret}` }, body: "{}" });
      expect(response.status).toBe(204);
      expect(response.headers.get("set-cookie")).toContain("Expires=Thu, 01 Jan 1970");
      expect(sessions.authenticated(secret)).toBe(false);
    } finally {
      fs.rmSync(path.join(dir, "web-manager", "push.json"), { force: true });
      base = saved; await new Promise<void>(resolve => alternate.close(() => resolve()));
    }
  });
});
