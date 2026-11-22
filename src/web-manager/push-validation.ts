import { createECDH } from "node:crypto";

export type ChromePushSubscription = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
};

function exactObject(value: unknown, keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).sort().join(",") === [...keys].sort().join(",");
}

function decodeKey(value: unknown, length: number): Buffer | null {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const decoded = Buffer.from(value, "base64url");
  return decoded.length === length && decoded.toString("base64url") === value ? decoded : null;
}

/** Accept only the Chrome endpoint shape observed in the Android POC. */
export function parseChromePushSubscription(value: unknown): ChromePushSubscription | null {
  if (!(exactObject(value, ["endpoint", "keys"]) || exactObject(value, ["endpoint", "keys", "expirationTime"])) ||
      ("expirationTime" in value && value.expirationTime !== null &&
        (typeof value.expirationTime !== "number" || !Number.isFinite(value.expirationTime) || value.expirationTime < 0)) ||
      typeof value.endpoint !== "string" ||
      value.endpoint.length > 2048 || !exactObject(value.keys, ["p256dh", "auth"])) return null;
  // This excludes alternate ports, credentials, fragments, queries, escapes and redirects.
  if (!/^https:\/\/fcm\.googleapis\.com\/fcm\/send\/[A-Za-z0-9_.~:-]+$/.test(value.endpoint)) return null;
  if ([".", ".."].includes(value.endpoint.slice(value.endpoint.lastIndexOf("/") + 1))) return null;
  const publicKey = decodeKey(value.keys.p256dh, 65);
  if (!publicKey || publicKey[0] !== 4 || !decodeKey(value.keys.auth, 16)) return null;
  try {
    const verifier = createECDH("prime256v1");
    verifier.generateKeys();
    verifier.computeSecret(publicKey);
  } catch { return null; }
  return { endpoint: value.endpoint, keys: { p256dh: value.keys.p256dh as string, auth: value.keys.auth as string } };
}
