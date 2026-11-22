import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createECDH, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InboxEvents } from "../src/broker/inbox-events.js";
import { PushDelivery, sendPush } from "../src/web-manager/push-delivery.js";
import { WebPushStore } from "../src/web-manager/push-store.js";
import { WebSessions } from "../src/web-manager/sessions.js";
import { sendNotification } from "web-push";

vi.mock("web-push", () => ({ sendNotification: vi.fn(async () => ({ statusCode: 201 })) }));

const dirs: string[] = [];
const id = (char: string) => `wr_${char.repeat(24)}`;
const snapshot = (...ids: string[]) => ({ state: "ok", total_pending: ids.length, overflow: false, requests: ids.map(request_id => ({ request_id, kind: "patch", status: "pending" })) });
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-push-delivery-")); dirs.push(dir);
  const sessions = new WebSessions(dir), token = sessions.pair(sessions.createPairing().code)!, session = sessions.identity(token)!;
  const store = new WebPushStore(dir), key = createECDH("prime256v1"); key.generateKeys(); store.publicKey();
  const sub = { endpoint: "https://fcm.googleapis.com/fcm/send/test", keys: { p256dh: key.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } };
  store.add(session, sub, x => sessions.activeIdentity(x));
  return { sessions, token, session, store, sub, events: new InboxEvents() };
}
afterEach(() => { vi.useRealTimers(); for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe("push delivery observation", () => {
  it("starts with a silent baseline and sends only for newly observed IDs", async () => {
    const f = fixture(); let current = snapshot(id("a"));
    const observe = vi.fn(async () => current), send = vi.fn(async () => {}), warn = vi.fn();
    const delivery = new PushDelivery(f.events, observe, f.store, f.sessions, warn, send);
    delivery.reconcile(); await flush(); expect(send).not.toHaveBeenCalled();
    f.events.changed(); await flush(); expect(send).not.toHaveBeenCalled();
    current = snapshot(id("a"), id("b")); f.events.changed(); await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    current = snapshot(id("b")); f.events.changed(); await flush(); expect(send).toHaveBeenCalledTimes(1);
    delivery.stop(); f.events.close();
  });

  it("registers before the initial read and follows an in-flight invalidation without overlapping", async () => {
    const f = fixture(); let release!: (value: ReturnType<typeof snapshot>) => void;
    const first = new Promise<ReturnType<typeof snapshot>>(resolve => { release = resolve; });
    let inflight = 0, max = 0;
    const observe = vi.fn(async () => { inflight++; max = Math.max(max, inflight); try { return observe.mock.calls.length === 1 ? await first : snapshot(id("a")); } finally { inflight--; } });
    const send = vi.fn(async () => {}), delivery = new PushDelivery(f.events, observe, f.store, f.sessions, vi.fn(), send);
    delivery.reconcile(); f.events.changed(); release(snapshot());
    await vi.waitFor(() => expect(observe).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(max).toBe(1); delivery.stop(); f.events.close();
  });

  it("suppresses uncertain snapshots and silently rebaselines on recovery", async () => {
    const f = fixture(); let current = snapshot(id("a"));
    const send = vi.fn(async () => {}), delivery = new PushDelivery(f.events, async () => current, f.store, f.sessions, vi.fn(), send);
    delivery.reconcile(); await flush();
    current = { ...snapshot(id("a"), id("b")), overflow: true }; f.events.changed(); await flush();
    current = snapshot(id("a"), id("b")); f.events.changed(); await flush(); expect(send).not.toHaveBeenCalled();
    current = snapshot(id("a"), id("b"), id("c")); f.events.changed(); await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    delivery.stop(); f.events.close();
  });

  it("removes an expired provider subscription and never sends to revoked sessions", async () => {
    const f = fixture(); let current = snapshot();
    const send = vi.fn(async () => { throw { statusCode: 410 }; });
    const delivery = new PushDelivery(f.events, async () => current, f.store, f.sessions, vi.fn(), send);
    delivery.reconcile(); await flush(); current = snapshot(id("a")); f.events.changed();
    await vi.waitFor(() => expect(f.store.has(f.session, f.sub.endpoint)).toBe(false));
    f.store.add(f.session, f.sub, x => f.sessions.activeIdentity(x)); delivery.reconcile(); await flush();
    f.sessions.logout(f.token); current = snapshot(id("a"), id("b")); f.events.changed(); await flush();
    expect(send).toHaveBeenCalledTimes(1); delivery.stop(); f.events.close();
  });
  it("does not remove a replacement subscription when an older send returns 410", async () => {
    const f = fixture(); let current = snapshot(), reject!: (error: unknown) => void;
    const pending = new Promise<void>((_resolve, rejectPromise) => { reject = rejectPromise; });
    const send = vi.fn(() => pending), delivery = new PushDelivery(f.events, async () => current, f.store, f.sessions, vi.fn(), send);
    delivery.reconcile(); await flush(); current = snapshot(id("a")); f.events.changed();
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    const replacement = { ...f.sub, keys: { ...f.sub.keys, auth: randomBytes(16).toString("base64url") } };
    f.store.add(f.session, replacement, x => f.sessions.activeIdentity(x)); reject({ statusCode: 410 });
    await flush(); expect(f.store.has(f.session, replacement.endpoint)).toBe(true);
    delivery.stop(); f.events.close();
  });
  it("uses payload-free short-lived sends with a bounded transport", async () => {
    const f = fixture(); let current = snapshot();
    const delivery = new PushDelivery(f.events, async () => current, f.store, f.sessions, vi.fn());
    delivery.reconcile(); await flush(); current = snapshot(id("a")); f.events.changed();
    await vi.waitFor(() => expect(sendNotification).toHaveBeenCalledOnce());
    expect(sendNotification).toHaveBeenCalledWith(f.sub, undefined, expect.objectContaining({ TTL: 300, timeout: 10_000, agent: expect.anything(), vapidDetails: expect.objectContaining({ subject: expect.stringMatching(/^mailto:/) }) }));
    delivery.stop(); f.events.close();
  });
  it("settles even if the provider response never finishes", async () => {
    const f = fixture(); vi.useFakeTimers();
    vi.mocked(sendNotification).mockImplementationOnce(() => new Promise(() => {}));
    const send = sendPush({ session: f.session, subscription: f.sub }, { publicKey: "public", privateKey: "private" });
    const rejected = expect(send).rejects.toThrow("Push deadline exceeded");
    await vi.advanceTimersByTimeAsync(10_000); await rejected; f.events.close();
  });
  it("stops observing after session expiration on the next invalidation", async () => {
    const f = fixture(), observe = vi.fn(async () => snapshot());
    const delivery = new PushDelivery(f.events, observe, f.store, f.sessions, vi.fn(), vi.fn());
    delivery.reconcile(); await flush(); expect(observe).toHaveBeenCalledTimes(1);
    f.sessions.logout(f.token); f.events.changed(); f.events.changed(); await flush();
    expect(observe).toHaveBeenCalledTimes(1); delivery.stop(); f.events.close();
  });
  it("coalesces changes during an in-flight send and resumes alerts for later changes", async () => {
    const f = fixture(); let current = snapshot(), release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const send = vi.fn().mockImplementationOnce(() => pending).mockResolvedValue(undefined);
    const observe = vi.fn(async () => current), delivery = new PushDelivery(f.events, observe, f.store, f.sessions, vi.fn(), send);
    delivery.reconcile(); await flush(); current = snapshot(id("a")); f.events.changed();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    current = snapshot(id("a"), id("b")); f.events.changed(); await flush(); release();
    await vi.waitFor(() => expect(observe).toHaveBeenCalledTimes(3)); await flush();
    expect(send).toHaveBeenCalledTimes(1);
    current = snapshot(id("a"), id("b"), id("c")); f.events.changed();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    delivery.stop(); f.events.close();
  });
});
