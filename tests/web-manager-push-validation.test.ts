import { createECDH, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseChromePushSubscription } from "../src/web-manager/push-validation.js";

function validSubscription() {
  const key = createECDH("prime256v1");
  key.generateKeys();
  return { endpoint: "https://fcm.googleapis.com/fcm/send/token_123:abc-def", keys: {
    p256dh: key.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url"),
  } };
}

describe("Chrome push subscription validation", () => {
  it("accepts a valid Chrome subscription", () => {
    const subscription = validSubscription();
    expect(parseChromePushSubscription(subscription)).toEqual(subscription);
    expect(parseChromePushSubscription({ ...subscription, expirationTime: null })).toEqual(subscription);
  });

  it.each([
    "http://fcm.googleapis.com/fcm/send/token",
    "https://fcm.googleapis.com.evil.test/fcm/send/token",
    "https://user@fcm.googleapis.com/fcm/send/token",
    "https://fcm.googleapis.com:443/fcm/send/token",
    "https://fcm.googleapis.com/fcm/send/token?redirect=1",
    "https://fcm.googleapis.com/fcm/send/token/extra",
    "https://fcm.googleapis.com/fcm/send/%2e%2e",
    "https://fcm.googleapis.com/fcm/send/..",
    "https://127.0.0.1/fcm/send/token",
  ])("rejects unsafe endpoint %s", endpoint => {
    expect(parseChromePushSubscription({ ...validSubscription(), endpoint })).toBeNull();
  });

  it("rejects malformed keys, invalid curve points and unexpected fields", () => {
    const value = validSubscription();
    expect(parseChromePushSubscription({ ...value, extra: true })).toBeNull();
    expect(parseChromePushSubscription({ ...value, keys: { ...value.keys, auth: value.keys.auth + "=" } })).toBeNull();
    expect(parseChromePushSubscription({ ...value, keys: { ...value.keys, p256dh: Buffer.alloc(65, 4).toString("base64url") } })).toBeNull();
    expect(parseChromePushSubscription({ ...value, keys: { ...value.keys, auth: "short" } })).toBeNull();
  });
});
