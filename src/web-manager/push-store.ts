import fs from "node:fs";
import path from "node:path";
import { createECDH, randomBytes } from "node:crypto";
import { parseChromePushSubscription, type ChromePushSubscription } from "./push-validation.js";

export type PushEntry = { session: string; subscription: ChromePushSubscription };
type State = { publicKey: string; privateKey: string; subscriptions: PushEntry[] };
const SESSION_ID = /^[a-f0-9]{64}$/;
const MAX_SUBSCRIPTIONS = 5;

function sameEntry(a: PushEntry, b: PushEntry): boolean {
  return a.session === b.session && a.subscription.endpoint === b.subscription.endpoint &&
    a.subscription.keys.p256dh === b.subscription.keys.p256dh && a.subscription.keys.auth === b.subscription.keys.auth;
}

export function encodeVapidPrivateKey(key: Buffer): string {
  if (key.length < 1 || key.length > 32) throw new Error("Invalid VAPID private key.");
  const padded = Buffer.alloc(32);
  key.copy(padded, 32 - key.length);
  return padded.toString("base64url");
}

/** Owner-only push state; callers provide identities established by WebSessions. */
export class WebPushStore {
  private readonly directory: string;
  private readonly file: string;

  constructor(stateDir: string) {
    this.directory = path.join(stateDir, "web-manager");
    this.file = path.join(this.directory, "push.json");
  }

  publicKey(): string {
    let state = this.read();
    if (!state) {
      const key = createECDH("prime256v1");
      key.generateKeys();
      state = { publicKey: key.getPublicKey().toString("base64url"), privateKey: encodeVapidPrivateKey(key.getPrivateKey()), subscriptions: [] };
      this.write(state);
    }
    return state.publicKey;
  }

  existingPublicKey(): string | null { return this.read()?.publicKey ?? null; }

  has(session: string, endpoint: string): boolean {
    return this.read()?.subscriptions.some(entry => entry.session === session && entry.subscription.endpoint === endpoint) ?? false;
  }

  matches(target: PushEntry): boolean {
    return this.read()?.subscriptions.some(entry => sameEntry(entry, target)) ?? false;
  }

  add(session: string, input: unknown, eligible: (session: string) => boolean): void {
    const subscription = parseChromePushSubscription(input);
    if (!SESSION_ID.test(session) || !eligible(session) || !subscription) throw new Error("Invalid push subscription.");
    const state = this.read();
    if (!state) throw new Error("Push key is unavailable.");
    const entries = state.subscriptions.filter(entry => eligible(entry.session) && entry.subscription.endpoint !== subscription.endpoint);
    if (entries.length >= MAX_SUBSCRIPTIONS) throw new Error("Push subscription limit reached.");
    state.subscriptions = [...entries, { session, subscription }];
    this.write(state);
  }

  remove(session: string, endpoint?: string): void {
    const state = this.read();
    if (!state) return;
    state.subscriptions = state.subscriptions.filter(entry => entry.session !== session || (endpoint !== undefined && entry.subscription.endpoint !== endpoint));
    this.write(state);
  }

  removeIfMatch(target: PushEntry): void {
    const state = this.read();
    if (!state) return;
    const previous = state.subscriptions.length;
    state.subscriptions = state.subscriptions.filter(entry => !sameEntry(entry, target));
    if (state.subscriptions.length !== previous) this.write(state);
  }

  clear(): void {
    const state = this.read();
    if (!state) return;
    state.subscriptions = [];
    this.write(state);
  }

  eligible(allowed: (session: string) => boolean): { publicKey: string; privateKey: string; subscriptions: PushEntry[] } | null {
    const state = this.read();
    if (!state) return null;
    return { publicKey: state.publicKey, privateKey: state.privateKey, subscriptions: state.subscriptions.filter(entry => allowed(entry.session)) };
  }

  private ensureDirectory(create: boolean): boolean {
    try {
      if (create) {
        try { fs.mkdirSync(this.directory, { mode: 0o700 }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      }
      const stat = fs.lstatSync(this.directory);
      if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 ||
          (typeof process.getuid === "function" && stat.uid !== process.getuid())) throw new Error("Unsafe push directory");
      return true;
    } catch (error) {
      if (!create && (error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw new Error("Push state is unavailable.");
    }
  }

  private read(): State | null {
    let fd: number | undefined;
    try {
      if (!this.ensureDirectory(false)) return null;
      fd = fs.openSync(this.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > 16_384 || (stat.mode & 0o077) !== 0 ||
          (typeof process.getuid === "function" && stat.uid !== process.getuid())) throw new Error("Unsafe push file");
      const state: unknown = JSON.parse(fs.readFileSync(fd, "utf8"));
      if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error("Invalid push state");
      const item = state as State;
      if (Object.keys(item).sort().join(",") !== "privateKey,publicKey,subscriptions" ||
          typeof item.publicKey !== "string" || typeof item.privateKey !== "string" ||
          !/^[A-Za-z0-9_-]{87}$/.test(item.publicKey) || !/^[A-Za-z0-9_-]{43}$/.test(item.privateKey) ||
          !Array.isArray(item.subscriptions) || item.subscriptions.length > MAX_SUBSCRIPTIONS ||
          !item.subscriptions.every(entry => entry && Object.keys(entry).sort().join(",") === "session,subscription" &&
            typeof entry.session === "string" && SESSION_ID.test(entry.session) && parseChromePushSubscription(entry.subscription))) {
        throw new Error("Invalid push state");
      }
      const key = createECDH("prime256v1");
      const privateKey = Buffer.from(item.privateKey, "base64url");
      if (privateKey.length !== 32 || privateKey.toString("base64url") !== item.privateKey) throw new Error("Invalid private key");
      key.setPrivateKey(privateKey);
      if (key.getPublicKey().toString("base64url") !== item.publicKey ||
          new Set(item.subscriptions.map(entry => entry.subscription.endpoint)).size !== item.subscriptions.length) throw new Error("Invalid push keys");
      return item;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new Error("Push state is unavailable.");
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }

  private write(state: State): void {
    this.ensureDirectory(true);
    const temp = path.join(this.directory, `.push-${randomBytes(16).toString("hex")}.tmp`);
    try {
      fs.writeFileSync(temp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
      fs.renameSync(temp, this.file);
    } finally {
      try { fs.unlinkSync(temp); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
  }
}
