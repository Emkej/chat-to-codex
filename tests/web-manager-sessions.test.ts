import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSessions } from "../src/web-manager/sessions.js";

const dirs: string[] = [];
function fixture(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-web-session-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("web sessions", () => {
  it("pairs once, persists only a hash, and survives reconstruction", () => {
    const dir = fixture();
    const sessions = new WebSessions(dir);
    const { code } = sessions.createPairing();
    const token = sessions.pair(code)!;
    expect(token).toBeTruthy();
    expect(sessions.pair(code)).toBeNull();
    const file = path.join(dir, "web-manager", "sessions.json");
    expect(fs.readFileSync(file, "utf8")).not.toContain(token);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(new WebSessions(dir).authenticated(token)).toBe(true);
  });

  it("expires, logs out, and revokes sessions and pending pairing", () => {
    vi.useFakeTimers();
    const sessions = new WebSessions(fixture());
    const first = sessions.pair(sessions.createPairing().code)!;
    const second = sessions.pair(sessions.createPairing().code)!;
    sessions.logout(first);
    expect(sessions.authenticated(first)).toBe(false);
    expect(sessions.authenticated(second)).toBe(true);
    vi.advanceTimersByTime(30 * 24 * 60 * 60_000 - 1);
    expect(sessions.authenticated(second)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(sessions.authenticated(second)).toBe(false);
    const pending = sessions.createPairing().code;
    sessions.revokeAll();
    expect(sessions.pair(pending)).toBeNull();
  });

  it("fails closed on corrupted state and limits invalid pairing attempts", () => {
    const dir = fixture();
    const sessions = new WebSessions(dir);
    const { code } = sessions.createPairing();
    for (let i = 0; i < 5; i++) expect(sessions.pair("INVALID")).toBeNull();
    expect(sessions.pair(code)).toBeNull();
    const file = path.join(dir, "web-manager", "sessions.json");
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, "invalid");
    expect(() => sessions.authenticated("a".repeat(43))).toThrow("unavailable");
  });

  it("rejects session files that are symlinks or readable by other users", () => {
    const dir = fixture();
    const sessions = new WebSessions(dir);
    const token = sessions.pair(sessions.createPairing().code)!;
    const file = path.join(dir, "web-manager", "sessions.json");
    fs.chmodSync(file, 0o644);
    expect(() => sessions.authenticated(token)).toThrow("unavailable");
    fs.unlinkSync(file);
    fs.symlinkSync(path.join(dir, "missing"), file);
    expect(() => sessions.authenticated(token)).toThrow("unavailable");
  });

  it("refuses a symlinked session directory without modifying its target", () => {
    const dir = fixture(), outside = fixture();
    fs.chmodSync(outside, 0o755);
    fs.symlinkSync(outside, path.join(dir, "web-manager"));
    const sessions = new WebSessions(dir);
    const code = sessions.createPairing().code;
    expect(() => sessions.pair(code)).toThrow();
    expect(fs.statSync(outside).mode & 0o777).toBe(0o755);
    expect(fs.readdirSync(outside)).toEqual([]);
  });
});
