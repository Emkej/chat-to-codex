import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { COMMAND_ID, CommandRequestError, OUTPUT_BYTES, terminal, validateInput, type CommandRecord } from "./types.js";
import { storeVersion } from '../inbox/store-version.js';
import { PersistentHistoryIndex, fullSourceStamp, sourceStamp, stampRecord } from '../inbox/persistent-history-index.js';
import { visitIndexed } from '../inbox/visit-indexed.js';

const KEYS = new Set(["id", "kind", "status", "workspaceId", "worktreeId", "argv", "cwd", "reason", "createdAt", "expiresAt", "startedAt", "resolvedAt", "resolutionCode", "leader", "result", "reservationRoot", "recoveryBlocked"]);
const date = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value));
function validateCommandRecord(value: unknown): asserts value is CommandRecord {
  const r = value as CommandRecord;
  if (!r || typeof r !== "object" || Array.isArray(r) || Object.keys(r).some((key) => !KEYS.has(key)) ||
    !COMMAND_ID.test(r.id) || r.kind !== "command" ||
    !["pending", "running", "completed", "failed", "interrupted", "rejected", "expired"].includes(r.status) ||
    typeof r.workspaceId !== "string" || !r.workspaceId ||
    (r.worktreeId !== undefined && (typeof r.worktreeId !== "string" || !r.worktreeId)) ||
    !date(r.createdAt) || !date(r.expiresAt) || (r.startedAt !== undefined && !date(r.startedAt)) ||
    (terminal(r) ? !date(r.resolvedAt) : r.resolvedAt !== undefined) ||
    (r.resolutionCode !== undefined && !/^[A-Z][A-Z0-9_]{0,63}$/.test(r.resolutionCode)) ||
    (r.reservationRoot !== undefined && (typeof r.reservationRoot !== 'string' || !path.isAbsolute(r.reservationRoot) || r.reservationRoot.length > 4096)) ||
    (r.recoveryBlocked !== undefined && (r.recoveryBlocked !== true || r.status !== 'interrupted' || !r.reservationRoot))) throw new Error("Invalid record");
  validateInput(r.argv, r.cwd, r.reason);
  if (r.leader !== undefined && (Object.keys(r.leader).sort().join() !== "pid,startTimeTicks" ||
    !Number.isSafeInteger(r.leader.pid) || r.leader.pid <= 0 || !/^\d+$/.test(r.leader.startTimeTicks))) throw new Error("Invalid leader");
  const execution = ["completed", "failed", "interrupted"].includes(r.status);
  if (execution !== (r.result !== undefined)) throw new Error("Invalid result state");
  if (r.status === "pending" && (r.startedAt || r.leader)) throw new Error("Invalid pending state");
  if (r.status === "completed" && (!r.startedAt || r.result?.outputIncomplete)) throw new Error("Invalid completion");
  if (r.result) {
    const out = r.result;
    if (Object.keys(out).some((key) => !["exitCode", "signal", "stdout", "stderr", "stdoutTruncated", "stderrTruncated", "outputIncomplete", "termination"].includes(key)) ||
      !(out.exitCode === null || Number.isSafeInteger(out.exitCode)) || !(out.signal === null || typeof out.signal === "string") ||
      typeof out.stdout !== "string" || typeof out.stderr !== "string" ||
      Buffer.byteLength(out.stdout) > OUTPUT_BYTES || Buffer.byteLength(out.stderr) > OUTPUT_BYTES ||
      [out.stdoutTruncated, out.stderrTruncated, out.outputIncomplete].some((v) => typeof v !== "boolean") ||
      (out.termination !== undefined && !["group", "leader", "absent", "different", "unavailable"].includes(out.termination))) throw new Error("Invalid output");
  }
}
function storageError(): CommandRequestError {
  return new CommandRequestError("INTERNAL_ERROR", "Command state could not be read or persisted.");
}

/** Installation writer lease is held by the broker; this store introduces no second owner. */
export class CommandRequestStore {
  readonly directory: string;
  private readonly historyIndex: PersistentHistoryIndex;
  onHistoryChange?: (id: string, record?: CommandRecord) => void;
  revision = 0;
  historyVersion(check?: () => void): Promise<string> {
    return storeVersion(this.directory, this.revision, check);
  }
  constructor(stateDir: string, private readonly onChange?: () => void) {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.directory = path.join(fs.realpathSync(stateDir), "command-requests");
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(this.directory).isSymbolicLink()) throw storageError();
    fs.chmodSync(this.directory, 0o700);
    this.historyIndex = new PersistentHistoryIndex(this.directory);
  }
  private file(id: string): string {
    if (!COMMAND_ID.test(id)) throw new CommandRequestError("COMMAND_REQUEST_NOT_FOUND", "Command request was not found.");
    return path.join(this.directory, `${id}.json`);
  }
  get(id: string): CommandRecord | null {
    let fd: number | undefined;
    try {
      fd = fs.openSync(this.file(id), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw storageError();
      const r: unknown = JSON.parse(fs.readFileSync(fd, "utf8"));
      validateCommandRecord(r);
      if (r.id !== id) throw storageError();
      return r;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      if (e instanceof CommandRequestError && e.code === "COMMAND_REQUEST_NOT_FOUND") throw e;
      throw storageError();
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  list(): CommandRecord[] {
    return fs.readdirSync(this.directory).filter((name) => name.endsWith(".json")).map((name) => {
      const r = this.get(name.slice(0, -5));
      if (!r) throw storageError();
      return r;
    });
  }
  async getObserved(id: string, signal: AbortSignal, check: () => void): Promise<CommandRecord | null> {
    let handle: fs.promises.FileHandle | undefined;
    try {
      check();
      handle = await fs.promises.open(this.file(id), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      check();
      const stat = await handle.stat({bigint: true});
      if (!stat.isFile() || stat.size > BigInt(4 * 1024 * 1024)) throw storageError();
      const value: unknown = JSON.parse(await handle.readFile({ encoding: 'utf8', signal }));
      check();
      const after = await handle.stat({bigint: true});
      if (sourceStamp(stat) !== sourceStamp(after) || stat.ctimeNs !== after.ctimeNs) throw storageError();
      validateCommandRecord(value);
      if (value.id !== id) throw storageError();
      return stampRecord(value, after);
    } catch (error) {
      check();
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw storageError();
    } finally { await handle?.close(); }
  }
  /** Read one validated record at a time without retaining history or following symlinks. */
  async visitObserved(signal: AbortSignal, check: () => void, visit: (record: CommandRecord) => void, indexed = false): Promise<void> {
    if (indexed) {
      try {
        await visitIndexed(this.directory, check, async (id, fallback) => {
          const value = await this.historyIndex.read(id, {signal, check}) as CommandRecord | null ?? await fallback(() => this.getObserved(id, signal, check));
          if (!value) throw storageError();
          return value;
        }, visit);
      } catch (error) { check(); throw storageError(); }
      return;
    }
    let directory: fs.Dir | undefined;
    try {
      check();
      directory = await fs.promises.opendir(this.directory);
      for (;;) {
        check();
        const entry = await directory.read();
        check();
        if (!entry) break;
        if (!entry.name.endsWith('.json')) continue;
        const id = entry.name.slice(0, -5);
        const value = await this.getObserved(id, signal, check);
        if (!value) throw storageError();
        visit(value);
      }
      check();
    } catch (error) { check(); throw storageError(); }
    finally { await directory?.close(); }
  }
  create(record: CommandRecord): void { this.persist(record, true); }
  update(record: CommandRecord): void { this.persist(record, false); }
  rememberHistory(record: CommandRecord): void { this.historyIndex.save(record); }
  async sweepHistoryIndex(progress?: () => void): Promise<void> { await this.historyIndex.sweep(progress); }
  remove(id: string): void { const file = this.file(id); if (!this.historyIndex.remove(id)) return; fs.unlinkSync(file); this.changed(id); }
  private changed(id: string, record?: CommandRecord): void {
    this.revision++;
    try { this.onChange?.(); } catch { /* Notification cannot change persistence outcome. */ }
    try { this.onHistoryChange?.(id, record); } catch { this.onHistoryChange = undefined; }
  }
  private persist(record: CommandRecord, create: boolean): void {
    const file = this.file(record.id);
    const temp = path.join(this.directory, `.${record.id}.${randomBytes(8).toString("hex")}.tmp`);
    let fd: number | undefined;
    let published = false;
    let stamp: string | undefined;
    try {
      validateCommandRecord(record);
      if (!create && !this.get(record.id)) throw storageError();
      fd = fs.openSync(temp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      fs.writeFileSync(fd, JSON.stringify(record));
      fs.fsyncSync(fd);
      if (create) { fs.linkSync(temp, file); published = true; fs.unlinkSync(temp); }
      else { fs.renameSync(temp, file); published = true; }
      try { stamp = fullSourceStamp(fs.fstatSync(fd, {bigint: true})); } catch { /* derived index can fall back to the source */ }
      try { fs.closeSync(fd); } catch { /* source was already published */ }
      fd = undefined;
      const dir = fs.openSync(this.directory, fs.constants.O_RDONLY);
      try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    } catch {
      throw storageError();
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      try { fs.unlinkSync(temp); } catch { /* already renamed/removed */ }
      if (published) { this.changed(record.id, record); this.historyIndex.save(record, stamp ?? ''); }
    }
  }
}
