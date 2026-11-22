import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { PairingManager } from "../pairing/manager.js";

export const SESSION_TTL_MS = 30 * 24 * 60 * 60_000;
const MAX_SESSIONS = 100;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
type Session = { hash: string; expiresAt: number };

/** Separate pairing domain and owner-only persisted session hashes for web access. */
export class WebSessions {
  private readonly pairing = new PairingManager("web-manager");
  private readonly file: string;

  constructor(stateDir: string) {
    this.file = path.join(stateDir, "web-manager", "sessions.json");
  }

  createPairing(): { code: string; expiresAt: number } {
    const { code, expiresAt } = this.pairing.create();
    return { code, expiresAt };
  }

  pair(code: string, ip?: string): string | null {
    if (!this.pairing.verify(code, ip).ok) return null;
    const token = randomBytes(32).toString("base64url");
    const now = Date.now();
    const sessions = this.read().filter((session) => session.expiresAt > now);
    if (sessions.length >= MAX_SESSIONS) throw new Error("Web session state is unavailable.");
    sessions.push({ hash: this.hash(token), expiresAt: now + SESSION_TTL_MS });
    this.write(sessions);
    return token;
  }

  authenticated(token: string): boolean {
    return this.identity(token) !== null;
  }

  identity(token: string): string | null {
    if (!TOKEN.test(token)) return null;
    const hash = this.hash(token);
    return this.activeIdentity(hash) ? hash : null;
  }

  activeIdentity(hash: string): boolean {
    if (!/^[a-f0-9]{64}$/.test(hash)) return false;
    return this.read().some((session) => session.expiresAt > Date.now() && session.hash === hash);
  }

  logout(token: string): void {
    if (!TOKEN.test(token)) return;
    const hash = this.hash(token);
    this.write(this.read().filter((session) => session.hash !== hash));
  }

  revokeAll(): void {
    this.pairing.invalidateAll();
    this.write([]);
  }

  private hash(token: string): string {
    return createHash("sha256").update(token).digest("hex");
  }

  private directory(create: boolean): boolean {
    const dir = path.dirname(this.file);
    try {
      if (create) {
        try { fs.mkdirSync(dir, { mode: 0o700 }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      }
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink() ||
        (typeof process.getuid === "function" && stat.uid !== process.getuid()) || (stat.mode & 0o077) !== 0) {
        throw new Error("Unsafe session directory");
      }
      return true;
    } catch (error) {
      if (!create && (error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw new Error("Web session state is unavailable.");
    }
  }

  private read(): Session[] {
    let data: unknown;
    let fd: number | undefined;
    try {
      if (!this.directory(false)) return [];
      fd = fs.openSync(this.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > 16_384 || (stat.mode & 0o077) !== 0 ||
        (typeof process.getuid === "function" && stat.uid !== process.getuid())) throw new Error("Unsafe session file");
      data = JSON.parse(fs.readFileSync(fd, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new Error("Web session state is unavailable.");
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    if (!Array.isArray(data) || data.length > MAX_SESSIONS || !data.every((entry: unknown) => {
      if (!entry || typeof entry !== "object") return false;
      const item = entry as Session;
      return Object.keys(item).sort().join(",") === "expiresAt,hash" &&
        typeof item.hash === "string" && /^[a-f0-9]{64}$/.test(item.hash) &&
        Number.isSafeInteger(item.expiresAt);
    })) throw new Error("Web session state is unavailable.");
    return data as Session[];
  }

  private write(sessions: Session[]): void {
    const dir = path.dirname(this.file);
    this.directory(true);
    const temp = path.join(dir, `.sessions-${randomBytes(16).toString("hex")}.tmp`);
    try {
      fs.writeFileSync(temp, JSON.stringify(sessions), { mode: 0o600, flag: "wx" });
      fs.renameSync(temp, this.file);
    } finally {
      try { fs.unlinkSync(temp); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
}
