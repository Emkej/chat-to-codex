import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createECDH, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { encodeVapidPrivateKey, WebPushStore } from "../src/web-manager/push-store.js";

const dirs: string[] = [];
function fixture() { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-push-")); dirs.push(dir); return dir; }
function subscription(token: string) {
  const key = createECDH("prime256v1"); key.generateKeys();
  return { endpoint: `https://fcm.googleapis.com/fcm/send/${token}`, keys: { p256dh: key.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } };
}
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe("owner-only push state", () => {
  it("preserves short private scalars as canonical 32-byte VAPID keys", () => {
    const encoded = encodeVapidPrivateKey(Buffer.from([1]));
    expect(Buffer.from(encoded, "base64url")).toEqual(Buffer.concat([Buffer.alloc(31), Buffer.from([1])]));
    const ecdh = createECDH("prime256v1"); ecdh.setPrivateKey(Buffer.from(encoded, "base64url"));
    expect(ecdh.getPublicKey()).toHaveLength(65);
  });
  it("persists a stable key and session-bound subscriptions with private permissions", () => {
    const dir = fixture(), store = new WebPushStore(dir), id = "a".repeat(64), sub = subscription("token");
    const key = store.publicKey(); store.add(id, sub, session => session === id);
    const file = path.join(dir, "web-manager", "push.json");
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(new WebPushStore(dir).publicKey()).toBe(key);
    expect(new WebPushStore(dir).has(id, sub.endpoint)).toBe(true);
    expect(store.has("b".repeat(64), sub.endpoint)).toBe(false);
    store.remove(id, sub.endpoint); expect(store.has(id, sub.endpoint)).toBe(false);
  });

  it("limits subscriptions, deduplicates endpoints and prunes expired sessions on add", () => {
    const store = new WebPushStore(fixture()), id = "a".repeat(64), other = "b".repeat(64);
    store.publicKey();
    for (let n = 0; n < 5; n++) store.add(id, subscription(`token${n}`), () => true);
    expect(() => store.add(id, subscription("overflow"), () => true)).toThrow("limit");
    const replacement = subscription("token0"); store.add(other, replacement, () => true);
    expect(store.has(id, replacement.endpoint)).toBe(false);
    expect(store.has(other, replacement.endpoint)).toBe(true);
    store.add(other, subscription("fresh"), session => session === other);
    store.clear(); expect(store.has(other, replacement.endpoint)).toBe(false);
  });

  it("fails closed for invalid sessions, unsafe files and malformed persisted state", () => {
    const dir = fixture(), store = new WebPushStore(dir), id = "a".repeat(64);
    store.publicKey();
    expect(() => store.add(id, subscription("token"), () => false)).toThrow();
    const file = path.join(dir, "web-manager", "push.json");
    fs.chmodSync(file, 0o644); expect(() => store.publicKey()).toThrow("unavailable");
    fs.chmodSync(file, 0o600); fs.writeFileSync(file, "{}"); expect(() => store.publicKey()).toThrow("unavailable");
    fs.unlinkSync(file); fs.symlinkSync(path.join(dir, "missing"), file);
    expect(() => store.publicKey()).toThrow("unavailable");
  });
});
