import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { addInboxItem, commandInboxItem, emptyInboxPage, type InboxPage } from "../inbox/contract.js";
import { HISTORY_RETENTION_MS } from "../inbox/retention.js";
import { HistoryCatalog } from "../inbox/history-catalog.js";
import { compact } from "../inbox/history-cache.js";
import type { RecordType } from "../inbox/history.js";
import { WriteReadBudget } from "../write-requests/read-budget.js";
import type { Workspace } from "../workspace/manager.js";
import { signalLinuxProcessIdentity } from "../broker/process-identity.js";
import { LifecycleMutex } from "../write-requests/lifecycle-mutex.js";
import type { TargetReservations } from "../broker/target-reservations.js";
import { CommandRequestStore } from "./store.js";
import { runCommand, type CommandRun, type RunnerOptions, type RunnerOutcome } from "./runner.js";
import { CommandRequestError, WINDOW_MS, emptyResult, terminal, validateInput, type CommandRecord } from "./types.js";

export interface CommandTarget { workspaceId: string; worktreeId?: string; workspace: Workspace }
export interface CommandServiceOptions {
  store: CommandRequestStore;
  resolveTarget: (workspaceId: string, worktreeId?: string) => CommandTarget;
  now?: () => number;
  runnerOptions?: RunnerOptions;
  signalLeader?: typeof signalLinuxProcessIdentity;
  reservations?: TargetReservations;
  onOutput?: () => void;
}
export class CommandRequestService {
  private readonly mutex = new LifecycleMutex();
  private active?: { record: CommandRecord; run: CommandRun; settled: Promise<void>; release: () => void };
  private readonly recoveryReservations = new Map<string, () => void>();
  private blocked = false;
  private closing = false;
  private initialized = false;
  private catalog?: HistoryCatalog;
  constructor(private readonly options: CommandServiceOptions) {}
  private now(): number { return (this.options.now ?? Date.now)(); }
  liveOutput(id: string): ReturnType<CommandRun["snapshot"]> {
    return this.active?.record.id === id ? this.active.run.snapshot() : undefined;
  }
  private timestamp(): string { return new Date(this.now()).toISOString(); }
  private requireReady(): void {
    if (!this.initialized) throw new CommandRequestError("INTERNAL_ERROR", "Command service is unavailable.");
  }
  private requireWritable(): void {
    this.requireReady();
    if (this.closing) throw new CommandRequestError("COMMAND_BUSY", "Command service is closing.");
  }
  async initialize(progress?: () => void): Promise<void> {
    await this.mutex.run(async () => {
      await this.options.store.sweepHistoryIndex(progress);
      const running: string[] = [], blocked: string[] = [];
      const seed: RecordType[] = [];
      await this.options.store.visitObserved(new AbortController().signal, () => {}, record => {
        seed.push(compact(record));
        if (record.status === "running") running.push(record.id);
        if (record.recoveryBlocked) blocked.push(record.id);
        this.options.store.rememberHistory(record);
        progress?.();
      });
      try { this.catalog = await HistoryCatalog.build(seed, progress); } catch { this.catalog = undefined; }
      this.options.store.onHistoryChange = (id, record) => {
        try { if (record) this.catalog?.put(record); else this.catalog?.remove(id); }
        catch { this.catalog = undefined; }
      };
      if (this.options.reservations) for (const id of blocked) {
        const record = this.options.store.get(id);
        if (!record?.reservationRoot) throw new CommandRequestError("COMMAND_RECOVERY_UNSAFE", "Command recovery target is unavailable.");
        const release = this.options.reservations.tryMutation(record.reservationRoot);
        if (!release) throw new CommandRequestError("COMMAND_RECOVERY_UNSAFE", "Command recovery target conflicts with an agent claim.");
        this.recoveryReservations.set(id, release);
      }
      for (const id of running) {
        const record = this.options.store.get(id);
        if (!record) throw new CommandRequestError('INTERNAL_ERROR', 'Command record disappeared during recovery.');
        let root = record.reservationRoot;
        if (this.options.reservations) {
          try { root ??= this.options.resolveTarget(record.workspaceId, record.worktreeId).workspace.root; }
          catch { throw new CommandRequestError("COMMAND_RECOVERY_UNSAFE", "Command recovery target is unavailable."); }
          const release = this.options.reservations.tryMutation(root);
          if (!release) throw new CommandRequestError("COMMAND_RECOVERY_UNSAFE", "Command recovery target conflicts with an agent claim.");
          this.recoveryReservations.set(id, release);
        }
        let termination: NonNullable<CommandRecord["result"]>["termination"] = "absent";
        try {
          if (record.leader) {
            const result = await (this.options.signalLeader ?? signalLinuxProcessIdentity)(record.leader);
            termination = result === "signaled" ? "leader" : result;
          }
        } catch { termination = "unavailable"; }
        this.options.store.update({ ...record, status: "interrupted", resolvedAt: this.timestamp(), resolutionCode: "BROKER_RESTART", result: { ...emptyResult(true), termination }, ...(this.options.reservations ? { reservationRoot: root!, recoveryBlocked: true } : {}) });
        progress?.();
      }
      await this.prune(progress);
      this.initialized = true;
    });
  }
  private project(record: CommandRecord, now: number): CommandRecord {
    return record.status === "pending" && Date.parse(record.expiresAt) <= now
      ? { ...record, status: "expired", resolvedAt: record.expiresAt, resolutionCode: "COMMAND_REQUEST_EXPIRED" } : record;
  }
  private async prune(progress?: () => void): Promise<void> {
    const now = this.now();
    const changes: Array<{ id: string; expired?: boolean }> = [];
    const signal = new AbortController().signal;
    const visit = (stored: CommandRecord) => {
      progress?.();
      if (stored.id === this.active?.record.id || stored.recoveryBlocked) return;
      const record = this.project(stored, now);
      if (terminal(record) && Date.parse(record.resolvedAt!) + HISTORY_RETENTION_MS <= now) changes.push({ id: record.id });
      else if (stored.status !== record.status) changes.push({ id: record.id, expired: true });
    };
    if (this.catalog && !this.blocked) {
      let scanned = 0;
      for (const id of this.catalog.maintenance(now)) {
        if (id !== this.active?.record.id && !this.recoveryReservations.has(id)) changes.push({id});
        progress?.();
        if (++scanned % 256 === 0) await new Promise<void>(resolve => setImmediate(resolve));
      }
    } else {
      // The fallback validates the complete history before making changes.
      await this.options.store.visitObserved(signal, () => {}, visit, true);
    }
    for (const [index, change] of changes.entries()) {
      const stored = this.options.store.get(change.id);
      if (!stored) throw new CommandRequestError('INTERNAL_ERROR', 'Command record disappeared during cleanup.');
      const current = this.project(stored, now);
      if (terminal(current) && Date.parse(current.resolvedAt!) + HISTORY_RETENTION_MS <= now) this.options.store.remove(change.id);
      else if (stored.status !== current.status) this.options.store.update(current);
      progress?.();
      if (index + 1 < changes.length) await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  private load(id: string, now: number): CommandRecord {
    const stored = this.options.store.get(id);
    if (!stored) throw new CommandRequestError("COMMAND_REQUEST_NOT_FOUND", "Command request was not found.");
    const record = this.project(stored, now);
    if (terminal(record) && Date.parse(record.resolvedAt!) + WINDOW_MS <= now) {
      throw new CommandRequestError("COMMAND_RESULT_UNAVAILABLE", "Command result is no longer available.");
    }
    return record;
  }
  /** Pure reads: no expiry persistence or cleanup, even at availability cutoffs. */
  get(id: string, target?: { workspaceId: string; worktreeId?: string }): CommandRecord {
    this.requireReady();
    const pinned = this.blocked && this.active?.record.id === id ? this.active.record : undefined;
    const stored = pinned ?? this.options.store.get(id);
    if (target && (!stored || stored.workspaceId !== target.workspaceId || stored.worktreeId !== target.worktreeId)) {
      throw new CommandRequestError("COMMAND_REQUEST_NOT_FOUND", "Command request was not found.");
    }
    return pinned ? structuredClone(pinned) : this.load(id, this.now());
  }
  listPending(target?: { workspaceId: string; worktreeId?: string }): CommandRecord[] {
    this.requireReady();
    const now = this.now();
    return this.options.store.list().map((r) => this.project(r, now)).filter((r) => r.status === "pending" &&
      (!target || (r.workspaceId === target.workspaceId && r.worktreeId === target.worktreeId)));
  }
  async observeInbox(options: { signal?: AbortSignal; timeoutMs?: number; at?: number } = {}): Promise<InboxPage> {
    this.requireReady();
    const budget = new WriteReadBudget(options.signal, options.timeoutMs);
    const page = emptyInboxPage(), now = options.at ?? this.now();
    const revision = this.options.store.revision;
    try {
      const visit = (record: CommandRecord) => {
        if (record.status === 'pending' && Date.parse(record.expiresAt) > now) addInboxItem(page, commandInboxItem(record));
      };
      if (this.catalog && !this.blocked) {
        let scanned = 0;
        for (const record of this.catalog.pending()) {
          budget.check();
          if (++scanned % 256 === 0) {await new Promise<void>(resolve => setImmediate(resolve)); budget.check();}
          visit(record as CommandRecord);
        }
      }
      else await this.options.store.visitObserved(budget.signal, () => budget.check(), visit, true);
      for (let i = 0; i < page.requests.length; i++) {
        const candidate = page.requests[i];
        const record = await this.options.store.getObserved(candidate.request_id, budget.signal, () => budget.check());
        if (!record || record.status !== 'pending' || JSON.stringify(commandInboxItem(record)) !== JSON.stringify(candidate)) {
          throw new CommandRequestError('INTERNAL_ERROR', 'Command metadata changed while observing inbox.');
        }
        page.requests[i] = commandInboxItem(record);
      }
      budget.check();
      if (this.options.store.revision !== revision) throw new CommandRequestError('INTERNAL_ERROR', 'Commands changed while observing inbox.');
      return page;
    } finally { budget.close(); }
  }
  async observeRequest(id: string, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<CommandRecord> {
    this.requireReady();
    const budget = new WriteReadBudget(options.signal, options.timeoutMs);
    try {
      const pinned = this.blocked && this.active?.record.id === id ? this.active.record : undefined;
      const stored = pinned ?? await this.options.store.getObserved(id, budget.signal, () => budget.check());
      if (!stored) throw new CommandRequestError('COMMAND_REQUEST_NOT_FOUND', 'Command request was not found.');
      const record = this.project(stored, this.now());
      if (terminal(record) && Date.parse(record.resolvedAt!) + WINDOW_MS <= this.now()) throw new CommandRequestError('COMMAND_RESULT_UNAVAILABLE', 'Command result is no longer available.');
      budget.check();
      return record;
    } finally { budget.close(); }
  }
  async visitHistory(budget: WriteReadBudget, visit: (record: CommandRecord) => void): Promise<void> {
    this.requireReady();
    // A write-then-error can leave a terminal file while the authoritative claim remains running.
    const pinned = this.blocked ? this.active : undefined;
    let sawPinned = false;
    await this.options.store.visitObserved(budget.signal, () => budget.check(), record => {
      if (pinned && record.id === pinned.record.id) { sawPinned = true; visit(pinned.record); }
      else visit(record);
    }, true);
    if ((this.blocked ? this.active : undefined) !== pinned || (pinned && !sawPinned)) {
      throw new CommandRequestError('INTERNAL_ERROR', 'Command history changed during observation.');
    }
  }
  historyRevision(): number { return this.options.store.revision; }
  historyCatalog(): HistoryCatalog | undefined { return this.blocked ? undefined : this.catalog; }
  historyVersion(check?: () => void): Promise<string> { return this.options.store.historyVersion(check); }
  async getHistoryRecord(id: string, budget: WriteReadBudget): Promise<CommandRecord | null> {
    this.requireReady();
    const pinned = this.blocked && this.active?.record.id === id ? this.active.record : undefined;
    return pinned ?? this.options.store.getObserved(id, budget.signal, () => budget.check());
  }
  private cwd(workspaceId: string, worktreeId: string | undefined, cwd: string): { abs: string; rel: string; root: string } {
    let target: CommandTarget;
    try { target = this.options.resolveTarget(workspaceId, worktreeId); }
    catch {
      throw new CommandRequestError(worktreeId ? "WORKTREE_UNAVAILABLE" : "WORKSPACE_UNAVAILABLE", "Command target is unavailable.");
    }
    try {
      if (path.posix.isAbsolute(cwd) || path.win32.isAbsolute(cwd) || /^[A-Za-z]:/.test(cwd) || /^workspace:/i.test(cwd)) throw new Error();
      const resolved = target.workspace.resolve(cwd, { allowSensitive: true });
      if (!fs.statSync(resolved.abs).isDirectory()) throw new Error();
      return { abs: resolved.abs, rel: resolved.rel || ".", root: target.workspace.root };
    } catch (e) {
      if (e instanceof CommandRequestError) throw e;
      const code = (e as { code?: string }).code;
      if (code === "UNKNOWN_WORKSPACE") throw new CommandRequestError("WORKSPACE_UNAVAILABLE", "Workspace is unavailable.");
      if (code?.startsWith("WORKTREE_")) throw new CommandRequestError("WORKTREE_UNAVAILABLE", "Worktree is unavailable.");
      throw new CommandRequestError("COMMAND_INVALID", "Command cwd must resolve to a directory within the target.");
    }
  }
  async create(input: { workspaceId: string; worktreeId?: string; argv: string[]; cwd?: string; reason: string }): Promise<CommandRecord> {
    return this.mutex.run(async () => {
      this.requireWritable(); await this.prune();
      const cwd = input.cwd ?? ".";
      validateInput(input.argv, cwd, input.reason);
      const resolved = this.cwd(input.workspaceId, input.worktreeId, cwd);
      const now = this.now();
      const record: CommandRecord = {
        id: `cr_${randomBytes(12).toString("hex")}`, kind: "command", status: "pending",
        workspaceId: input.workspaceId, ...(input.worktreeId ? { worktreeId: input.worktreeId } : {}),
        argv: [...input.argv], cwd: resolved.rel, reason: input.reason,
        createdAt: new Date(now).toISOString(), expiresAt: new Date(now + WINDOW_MS).toISOString(),
      };
      this.options.store.create(record);
      return structuredClone(record);
    });
  }
  private pending(id: string): CommandRecord {
    const record = this.load(id, this.now());
    if (record.status === "expired") throw new CommandRequestError("COMMAND_REQUEST_EXPIRED", "Command request expired.");
    if (record.status !== "pending") throw new CommandRequestError("COMMAND_REQUEST_NOT_PENDING", "Command request is not pending.");
    return record;
  }
  async reject(id: string): Promise<CommandRecord> {
    return this.mutex.run(async () => {
      this.requireWritable(); await this.prune();
      const record: CommandRecord = { ...this.pending(id), status: "rejected", resolvedAt: this.timestamp() };
      this.options.store.update(record); await this.prune();
      return record;
    });
  }
  async approve(id: string): Promise<CommandRecord> {
    return this.mutex.run(async () => {
      this.requireWritable(); await this.prune();
      const pending = this.pending(id);
      if (this.active || this.blocked || this.closing) throw new CommandRequestError("COMMAND_BUSY", "Command execution is busy or requires broker recovery.");
      const cwd = this.cwd(pending.workspaceId, pending.worktreeId, pending.cwd);
      const release = this.options.reservations ? this.options.reservations.tryMutation(cwd.root) : () => {};
      if (!release) throw new CommandRequestError("COMMAND_BUSY", "Target is busy with an agent turn.");
      const record: CommandRecord = { ...pending, status: "running", ...(this.options.reservations ? { reservationRoot: cwd.root } : {}) };
      try { this.options.store.update(record); } catch (error) { release(); throw error; } // Durable claim before any process attempt.
      const run = runCommand(record.argv, cwd.abs, { ...this.options.runnerOptions, onOutput: this.options.onOutput });
      const settled = run.done.then((outcome) => this.mutex.run(() => this.resolve(record, outcome)));
      this.active = { record, run, settled, release };
      const spawned = await run.started;
      if (!spawned) {
        const outcome = await run.done;
        await this.resolve(record, outcome);
        const receipt = this.get(id);
        if (receipt.status === "running") throw new CommandRequestError("INTERNAL_ERROR", "Command terminal state could not be persisted.");
        return receipt;
      }
      Object.assign(record, spawned);
      try { this.options.store.update(record); }
      catch (e) { this.blocked = true; void run.interrupt("COMMAND_OUTPUT_INCOMPLETE"); throw e; }
      return structuredClone(record);
    });
  }
  private async resolve(record: CommandRecord, outcome: RunnerOutcome): Promise<void> {
    // The pre-spawn path can persist synchronously before the queued completion runs.
    if (this.active?.record.id !== record.id) return;
    try {
      const uncertain = outcome.status === 'interrupted' && Boolean(this.options.reservations);
      this.options.store.update({ ...record, ...outcome, resolvedAt: this.timestamp(), ...(uncertain ? { recoveryBlocked: true } : {}) });
      if (uncertain) this.recoveryReservations.set(record.id, this.active.release);
      else this.active.release();
      this.active = undefined;
      await this.prune();
    } catch { this.blocked = true; /* Durable running stays non-retryable. */ }
  }
  async resolveRecovery(id: string): Promise<CommandRecord> {
    return this.mutex.run(() => {
      const record = this.options.store.get(id), release = this.recoveryReservations.get(id);
      if (!record?.recoveryBlocked || !release) throw new CommandRequestError('COMMAND_RECOVERY_NOT_BLOCKED', 'Command recovery does not need resolution.');
      const { recoveryBlocked: _blocked, ...resolved } = record;
      this.options.store.update(resolved);
      this.recoveryReservations.delete(id);
      release();
      return resolved;
    });
  }
  recoveryBlocks(): Array<{ id: string; workspaceId: string; worktreeId?: string }> {
    return [...this.recoveryReservations.keys()].map(id => {
      const record = this.options.store.get(id);
      if (!record?.recoveryBlocked) throw new CommandRequestError('COMMAND_RECOVERY_UNSAFE', 'Command recovery state is unavailable.');
      return { id, workspaceId: record.workspaceId, ...(record.worktreeId ? { worktreeId: record.worktreeId } : {}) };
    });
  }
  async close(): Promise<void> {
    this.closing = true;
    const active = this.active;
    if (active) { await active.run.interrupt("BROKER_SHUTDOWN"); await active.settled; }
    await this.mutex.run(() => {});
  }
}
