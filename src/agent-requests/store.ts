import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { AgentChanges } from './changes.js';

export const AGENT_ID = /^ar_[a-f0-9]{24}$/;
export type AgentStatus = "pending" | "starting" | "running" | "completed" | "failed" | "interrupted" | "unknown" | "rejected" | "expired";
export interface AgentRecord {
  id: string;
  kind: "agent";
  status: AgentStatus;
  workspaceId: string;
  worktreeId?: string;
  targetRoot: string;
  prompt: string;
  model: string;
  modelProvider?: string;
  effort: string;
  createdAt: string;
  expiresAt: string;
  threadId?: string;
  turnId?: string;
  resolvedAt?: string;
  summary?: string;
  inactiveVerifiedAt?: string;
  changeSequence?: number;
}
export type AgentMetadata = Omit<AgentRecord, 'prompt' | 'summary'>;
function metadata(record: AgentRecord): AgentMetadata {
  const { prompt: _prompt, summary: _summary, ...rest } = record;
  return rest;
}

const keys = new Set(["id", "kind", "status", "workspaceId", "worktreeId", "targetRoot", "prompt", "model", "modelProvider", "effort", "createdAt", "expiresAt", "threadId", "turnId", "resolvedAt", "summary", "inactiveVerifiedAt", "changeSequence"]);
const states = new Set<AgentStatus>(["pending", "starting", "running", "completed", "failed", "interrupted", "unknown", "rejected", "expired"]);
const terminal = new Set<AgentStatus>(["completed", "failed", "interrupted", "rejected", "expired"]);
const nonempty = (v: unknown): v is string => typeof v === "string" && v.length > 0 && !v.includes("\0");
const bounded = (v: unknown, max: number): v is string => nonempty(v) && Buffer.byteLength(v) <= max;
const date = (v: unknown): boolean => typeof v === "string" && Number.isFinite(Date.parse(v));

function validate(value: unknown): asserts value is AgentRecord {
  const r = value as AgentRecord;
  if (!r || typeof r !== "object" || Array.isArray(r) || Object.keys(r).some(k => !keys.has(k)) ||
      !AGENT_ID.test(r.id) || r.kind !== "agent" || !states.has(r.status) || !bounded(r.workspaceId, 4096) ||
      (r.worktreeId !== undefined && !bounded(r.worktreeId, 4096)) || !bounded(r.targetRoot, 4096) || !path.isAbsolute(r.targetRoot) || !bounded(r.prompt, 64 * 1024) ||
      !bounded(r.model, 256) || (r.modelProvider !== undefined && !bounded(r.modelProvider, 256)) || !bounded(r.effort, 128) || !date(r.createdAt) || !date(r.expiresAt) ||
      (r.threadId !== undefined && !bounded(r.threadId, 1024)) || (r.turnId !== undefined && !bounded(r.turnId, 1024)) ||
      (r.turnId !== undefined && r.threadId === undefined) || (terminal.has(r.status) ? !date(r.resolvedAt) : r.resolvedAt !== undefined) ||
      (r.inactiveVerifiedAt !== undefined && (r.status !== "unknown" || !date(r.inactiveVerifiedAt))) || (r.changeSequence !== undefined && (!Number.isSafeInteger(r.changeSequence) || r.changeSequence < 1 || r.changeSequence > 999_999_999_999_999)) ||
      (r.summary !== undefined && (typeof r.summary !== "string" || Buffer.byteLength(r.summary) > 8 * 1024))) {
    throw new Error("Invalid agent record.");
  }
}

/** Durable source records; the caller owns the broker's installation lease. */
export class AgentRequestStore {
  readonly directory: string;
  revision = 0;
  readonly changes: AgentChanges;
  private readonly records = new Map<string, AgentMetadata>();
  constructor(stateDir: string, private readonly onChange?: () => void) {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.directory = path.join(fs.realpathSync(stateDir), "agent-requests");
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(this.directory).isSymbolicLink()) throw new Error("Agent state unavailable.");
    fs.chmodSync(this.directory, 0o700);
    for (const name of fs.readdirSync(this.directory).filter(name => name.endsWith('.json'))) {
      const record = this.get(name.slice(0, -5));
      if (!record) throw new Error('Agent state unavailable.');
      this.records.set(record.id, metadata(record));
    }
    this.changes = new AgentChanges(fs.realpathSync(stateDir), this.list());
  }
  private file(id: string): string {
    if (!AGENT_ID.test(id)) throw new Error("Invalid agent ID.");
    return path.join(this.directory, `${id}.json`);
  }
  get(id: string): AgentRecord | null {
    let fd: number | undefined;
    try {
      fd = fs.openSync(this.file(id), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const stat = fs.fstatSync(fd);
      // JSON escaping can expand a valid 64 KiB prompt substantially.
      if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error();
      const record: unknown = JSON.parse(fs.readFileSync(fd, "utf8"));
      validate(record);
      if (record.id !== id) throw new Error();
      return record;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new Error("Agent state unavailable.");
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  list(): AgentMetadata[] {
    return [...this.records.values()].map(record => ({ ...record }));
  }
  get size(): number { return this.records.size; }
  create(record: AgentRecord): void { this.persist(record, true); }
  update(record: AgentRecord): void { this.persist(record, false); }
  remove(id: string): void {
    fs.unlinkSync(this.file(id));
    this.records.delete(id);
    this.changes.removed(id);
    this.revision++;
    const dir = fs.openSync(this.directory, fs.constants.O_RDONLY);
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    try { this.onChange?.(); } catch { /* advisory only */ }
  }
  private persist(record: AgentRecord, create: boolean): void {
    validate(record);
    record = { ...record, changeSequence: this.changes.reserve() };
    const file = this.file(record.id);
    const temporary = path.join(this.directory, `.${record.id}.${randomBytes(8).toString("hex")}.tmp`);
    let fd: number | undefined;
    let published = false;
    try {
      if (!create) {
        const previous = this.get(record.id);
        if (!previous || (["id", "kind", "workspaceId", "worktreeId", "targetRoot", "prompt", "model", "effort", "createdAt", "expiresAt"] as const)
          .some(key => previous[key] !== record[key]) ||
          (previous.threadId !== undefined && previous.threadId !== record.threadId) ||
          (previous.modelProvider !== undefined && previous.modelProvider !== record.modelProvider) ||
          (previous.turnId !== undefined && previous.turnId !== record.turnId)) throw new Error();
      }
      fd = fs.openSync(temporary, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      fs.writeFileSync(fd, JSON.stringify(record));
      fs.fsyncSync(fd);
      if (create) { fs.linkSync(temporary, file); published = true; fs.unlinkSync(temporary); }
      else { fs.renameSync(temporary, file); published = true; }
      const dir = fs.openSync(this.directory, fs.constants.O_RDONLY);
      try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    } catch { throw new Error("Agent state unavailable."); }
    finally {
      if (fd !== undefined) fs.closeSync(fd);
      try { fs.unlinkSync(temporary); } catch { /* already removed */ }
      if (published) { this.records.set(record.id, metadata(record)); this.revision++; this.changes.changed(record); try { this.onChange?.(); } catch { /* advisory only */ } }
    }
  }
}
