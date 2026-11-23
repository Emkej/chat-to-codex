import { randomBytes } from "node:crypto";
import { addInboxItem, emptyInboxPage, patchInboxItem, type InboxPage } from "../inbox/contract.js";
import { HISTORY_RETENTION_MS } from "../inbox/retention.js";
import { HistoryCatalog } from "../inbox/history-catalog.js";
import { compact } from "../inbox/history-cache.js";
import type { RecordType } from "../inbox/history.js";
import { LifecycleMutex } from "./lifecycle-mutex.js";
import type { TargetReservations } from "../broker/target-reservations.js";
import { WriteReadBudget } from "./read-budget.js";
import { observePending, observeRequest, type WriteObservationOptions, type PendingObservation } from "./observation.js";
import { Workspace, WorkspaceError } from "../workspace/manager.js";
import { WorktreeError } from "../workspace/worktrees.js";
import { commitPreparedPatch, type ApplyHooks } from "./apply.js";
import { preparePatch, type PreparedPatch } from "./patch.js";
import { createTextEditPatch, type TextEdit } from "./text-edits.js";
import {
  terminalExpired,
  terminalReceiptPastRetention,
  terminalRecord,
  WriteRequestStore,
} from "./store.js";
import {
  toReceipt,
  WriteRequestError,
  type WritePrecondition,
  type WriteRequestFile,
  type WriteRequestReceipt,
  type WriteRequestRecord,
  type WriteRequestStatus,
} from "./types.js";

export interface ResolvedWriteTarget {
  workspace: Workspace;
  workspaceId: string;
  worktreeId?: string;
}

export type ResolveWriteTarget = (workspaceId: string, worktreeId?: string) => ResolvedWriteTarget | Promise<ResolvedWriteTarget>;

export interface WriteRequestServiceOptions {
  store: WriteRequestStore;
  resolveTarget: ResolveWriteTarget;
  protectedRoots: readonly string[];
  now?: () => number;
  newId?: () => string;
  applyHooks?: ApplyHooks;
  reservations?: TargetReservations;
}

export interface ListWriteRequestsOptions {
  workspaceId?: string;
  /** undefined = any worktree, null = the registered main workspace, string = that derived worktree. */
  worktreeId?: string | null;
  status?: WriteRequestStatus;
  limit?: number;
}

export type WriteRequestDetails = WriteRequestReceipt & { patch?: string };

const PENDING_TTL_MS = 60 * 60 * 1000;

function targetError(error: unknown): WriteRequestError {
  if (error instanceof WriteRequestError) return error;
  if (error instanceof WorktreeError) {
    return new WriteRequestError("WORKTREE_UNAVAILABLE", "Selected worktree is unavailable.", { cause: error });
  }
  if (error instanceof WorkspaceError) {
    return new WriteRequestError("WORKSPACE_UNAVAILABLE", "Selected workspace is unavailable.", { cause: error });
  }
  return new WriteRequestError("WORKSPACE_UNAVAILABLE", "Selected workspace is unavailable.",
    error instanceof Error ? { cause: error } : undefined);
}

function samePreparation(record: WriteRequestRecord, prepared: PreparedPatch): boolean {
  return JSON.stringify(record.files) === JSON.stringify(prepared.receiptFiles)
    && JSON.stringify(record.preconditions) === JSON.stringify(prepared.preconditions);
}

function requestId(): string {
  return "wr_" + randomBytes(12).toString("hex");
}

function initialRecord(
  id: string,
  target: ResolvedWriteTarget,
  approvalMode: "manual-local" | "host-confirmed",
  prepared: PreparedPatch,
  now: number,
  patch?: string
): WriteRequestRecord {
  const createdAt = new Date(now).toISOString();
  return {
    id,
    kind: "patch",
    status: approvalMode === "manual-local" ? "pending" : "failed",
    workspaceId: target.workspaceId,
    ...(target.worktreeId ? { worktreeId: target.worktreeId } : {}),
    approvalMode,
    files: prepared.receiptFiles,
    preconditions: prepared.preconditions,
    ...(patch !== undefined ? { patch } : {}),
    createdAt,
    ...(approvalMode === "manual-local" ? { expiresAt: new Date(now + PENDING_TTL_MS).toISOString() } : {}),
  };
}

function hostReceipt(
  base: WriteRequestRecord,
  status: Exclude<WriteRequestStatus, "pending">,
  now: number,
  code?: string
): WriteRequestRecord {
  return terminalRecord(base, status, new Date(now).toISOString(), code);
}

/** The one write lifecycle shared by all broker adapters. */
export class WriteRequestService {
  private readonly mutex = new LifecycleMutex();
  private catalog?: HistoryCatalog;
  private blockedByRollback = false;
  private readonly store: WriteRequestStore;
  private readonly resolveTarget: ResolveWriteTarget;
  private readonly protectedRoots: readonly string[];
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly applyHooks?: ApplyHooks;
  private readonly reservations?: TargetReservations;

  constructor(options: WriteRequestServiceOptions) {
    this.store = options.store;
    this.resolveTarget = options.resolveTarget;
    this.protectedRoots = options.protectedRoots;
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? requestId;
    this.applyHooks = options.applyHooks;
    this.reservations = options.reservations;
  }

  /** Reconcile expired requests and prune aged receipts before the broker serves reads. */
  async initialize(progress?: () => void): Promise<void> {
    await this.mutex.run(async () => { await this.store.sweepHistoryIndex(progress); await this.expireAndPruneLocked(true, progress); });
  }

  async createManualRequest(input: { workspaceId: string; worktreeId?: string; patch: string }): Promise<WriteRequestReceipt> {
    const target = await this.resolve(input.workspaceId, input.worktreeId);
    const prepared = preparePatch(target.workspace, input.patch, this.protectedRoots);
    return this.mutex.run(async () => {
      this.assertWritable();
      await this.expireAndPruneLocked();
      const record = initialRecord(this.newId(), target, "manual-local", prepared, this.now(), input.patch);
      this.store.create(record);
      return toReceipt(record);
    });
  }

  async createTextEditRequest(input: {
    workspaceId: string;
    worktreeId?: string;
    edits: readonly TextEdit[];
  }): Promise<WriteRequestReceipt> {
    const target = await this.resolve(input.workspaceId, input.worktreeId);
    const patch = createTextEditPatch(target.workspace, input.edits, this.protectedRoots);
    return this.createManualRequest({
      workspaceId: input.workspaceId,
      ...(input.worktreeId ? { worktreeId: input.worktreeId } : {}),
      patch,
    });
  }

  async approveManualRequest(id: string): Promise<WriteRequestReceipt> {
    return this.mutex.run(async () => {
      this.assertWritable();
      await this.expireAndPruneLocked();
      const request = this.requireRequest(id);
      if (request.status === "expired") throw new WriteRequestError("WRITE_REQUEST_EXPIRED", "Write request has expired.");
      if (request.status !== "pending" || request.approvalMode !== "manual-local") {
        throw new WriteRequestError("WRITE_REQUEST_NOT_PENDING", "Write request is no longer pending.");
      }

      let target: ResolvedWriteTarget;
      try {
        target = await this.resolve(request.workspaceId, request.worktreeId);
      } catch (error) { return this.persistStale(request, error); }
      const release = this.reserve(target.workspace.root);
      try {
      let prepared: PreparedPatch;
      try {
        prepared = preparePatch(target.workspace, request.patch!, this.protectedRoots);
        if (!samePreparation(request, prepared)) throw new WriteRequestError("WRITE_STALE", "A patch precondition changed.");
      } catch (error) {
        return this.persistStale(request, error);
      }

      let transaction;
      try {
        transaction = await commitPreparedPatch(prepared, request.id, this.applyHooks);
      } catch (error) {
        return this.persistApplyFailure(request, error);
      }

      const applied = terminalRecord(request, "applied", new Date(this.now()).toISOString());
      try {
        this.store.update(applied);
      } catch (error) {
        const rollback = await transaction.rollback();
        await transaction.cleanup();
        if (!rollback.ok) {
          this.blockedByRollback = true;
          throw new WriteRequestError("WRITE_ROLLBACK_FAILED", "Receipt persistence failed and workspace rollback was unresolved.",
            error instanceof Error ? { cause: error } : undefined);
        }
        throw error;
      }
      await transaction.cleanup();
      return toReceipt(applied);
      } finally { release(); }
    });
  }

  async rejectManualRequest(id: string): Promise<WriteRequestReceipt> {
    return this.mutex.run(async () => {
      this.assertWritable();
      await this.expireAndPruneLocked();
      const request = this.requireRequest(id);
      if (request.status === "expired") throw new WriteRequestError("WRITE_REQUEST_EXPIRED", "Write request has expired.");
      if (request.status !== "pending" || request.approvalMode !== "manual-local") {
        throw new WriteRequestError("WRITE_REQUEST_NOT_PENDING", "Write request is no longer pending.");
      }
      const rejected = terminalRecord(request, "rejected", new Date(this.now()).toISOString());
      this.store.update(rejected);
      return toReceipt(rejected);
    });
  }

  async applyHostConfirmedPatch(input: { workspaceId: string; worktreeId?: string; patch: string }): Promise<WriteRequestReceipt> {
    const target = await this.resolve(input.workspaceId, input.worktreeId);
    const prepared = preparePatch(target.workspace, input.patch, this.protectedRoots);
    const base = initialRecord(this.newId(), target, "host-confirmed", prepared, this.now());
    return this.mutex.run(async () => {
      this.assertWritable();
      let resolved: ResolvedWriteTarget;
      try {
        resolved = await this.resolve(input.workspaceId, input.worktreeId);
      } catch (error) {
        const stale = hostReceipt(base, "stale", this.now(), this.underlyingCode(error));
        this.store.create(stale);
        throw new WriteRequestError("WRITE_STALE", "Patch target changed before commit.");
      }
      const release = this.reserve(resolved.workspace.root);
      try {
      let current: PreparedPatch;
      try {
        current = preparePatch(resolved.workspace, input.patch, this.protectedRoots);
        if (!samePreparation(base, current)) throw new WriteRequestError("WRITE_STALE", "A patch precondition changed.");
      } catch (error) {
        const stale = hostReceipt(base, "stale", this.now(), this.underlyingCode(error));
        this.store.create(stale);
        throw new WriteRequestError("WRITE_STALE", "Patch target changed before commit.");
      }

      let transaction;
      try {
        transaction = await commitPreparedPatch(current, base.id, this.applyHooks);
      } catch (error) {
        return this.persistHostFailure(base, error);
      }

      const applied = hostReceipt(base, "applied", this.now());
      try {
        this.store.create(applied);
      } catch (error) {
        const rollback = await transaction.rollback();
        await transaction.cleanup();
        if (!rollback.ok) {
          this.blockedByRollback = true;
          throw new WriteRequestError("WRITE_ROLLBACK_FAILED", "Receipt persistence failed and workspace rollback was unresolved.",
            error instanceof Error ? { cause: error } : undefined);
        }
        throw error;
      }
      await transaction.cleanup();
      return toReceipt(applied);
      } finally { release(); }
    });
  }

  async listRequests(options: ListWriteRequestsOptions = {}): Promise<WriteRequestReceipt[]> {
    return this.mutex.run(async () => {
      if (!this.blockedByRollback) await this.expireAndPruneLocked();
      const limit = Math.min(100, Math.max(1, Math.floor(options.limit ?? 50)));
      const selected: Array<Pick<WriteRequestRecord, 'id' | 'createdAt' | 'resolvedAt' | 'workspaceId' | 'worktreeId' | 'status' | 'expiresAt'>> = [];
      await this.store.visitMaintenance(record => {
        if ((options.workspaceId !== undefined && record.workspaceId !== options.workspaceId) ||
          (options.worktreeId !== undefined && record.worktreeId !== (options.worktreeId ?? undefined)) ||
          (options.status !== undefined && record.status !== options.status)) return;
        const index = selected.findIndex(entry => Date.parse(entry.resolvedAt ?? entry.createdAt) < Date.parse(record.resolvedAt ?? record.createdAt) ||
          (Date.parse(entry.resolvedAt ?? entry.createdAt) === Date.parse(record.resolvedAt ?? record.createdAt) && entry.id.localeCompare(record.id) > 0));
        const key = {id: record.id, createdAt: record.createdAt, resolvedAt: record.resolvedAt, workspaceId: record.workspaceId, worktreeId: record.worktreeId, status: record.status, expiresAt: record.expiresAt};
        if (index < 0) { if (selected.length < limit) selected.push(key); }
        else { if (selected.length === limit) selected.pop(); selected.splice(index, 0, key); }
      });
      const control = {signal: new AbortController().signal, check() {}};
      const receipts: WriteRequestReceipt[] = [];
      for (const entry of selected) {
        const record = await this.store.getObserved(entry.id, control);
        if (!record) throw new WriteRequestError('WRITE_RECEIPT_PERSIST_FAILED', 'Write-request record disappeared while listing.');
        if (record.workspaceId !== entry.workspaceId || record.worktreeId !== entry.worktreeId || record.status !== entry.status || record.createdAt !== entry.createdAt || record.resolvedAt !== entry.resolvedAt || record.expiresAt !== entry.expiresAt || terminalExpired(record, new Date(this.now()).toISOString())) {
          throw new WriteRequestError('WRITE_RECEIPT_PERSIST_FAILED', 'Write-request metadata changed while listing.');
        }
        receipts.push(toReceipt(record));
      }
      return receipts;
    });
  }

  async observePending(workspaceId?: string, limit = 100, options: WriteObservationOptions = {}): Promise<PendingObservation> {
    return this.readObserved(options, async (budget, now) => {
      if (!this.catalog) return observePending(this.store, budget, now, workspaceId, limit);
      const revision = this.store.revision;
      const counts: Record<string, number> = Object.create(null);
      const pageLimit = Math.min(100, Math.max(1, Math.floor(limit))), selected: RecordType[] = [];
      let matched = 0;
      let scanned = 0;
      for (const record of this.catalog.pending()) {
        budget.check();
        if (++scanned % 256 === 0) {await new Promise<void>(resolve => setImmediate(resolve)); budget.check();}
        if (Date.parse(record.expiresAt!) <= now) continue;
        counts[record.workspaceId] = (counts[record.workspaceId] ?? 0) + 1;
        if (workspaceId === undefined || record.workspaceId !== workspaceId) continue;
        matched++;
        const index = selected.findIndex(entry => Date.parse(record.createdAt) > Date.parse(entry.createdAt) ||
          (Date.parse(record.createdAt) === Date.parse(entry.createdAt) && record.id.localeCompare(entry.id) < 0));
        if (index < 0) {if (selected.length < pageLimit) selected.push(record);}
        else {if (selected.length === pageLimit) selected.pop(); selected.splice(index, 0, record);}
      }
      const requests: WriteRequestReceipt[] = [];
      for (const metadata of selected) {
        const record = await this.store.getObserved(metadata.id, budget);
        if (!record || JSON.stringify(compact(record)) !== JSON.stringify(metadata)) throw new WriteRequestError('WRITE_RECEIPT_PERSIST_FAILED', 'Write-request metadata changed while observing pending requests.');
        requests.push(toReceipt(record));
      }
      budget.check();
      if (this.store.revision !== revision) throw new WriteRequestError('WRITE_RECEIPT_PERSIST_FAILED', 'Write requests changed while observing pending requests.');
      return {counts, requests, overflow:matched > pageLimit};
    });
  }

  async observeInbox(options: WriteObservationOptions & { at?: number; includeFiles?: boolean } = {}): Promise<InboxPage> {
    return this.readObserved(options, async (budget, now) => {
      now = options.at ?? now;
      const revision = this.store.revision;
      const page = emptyInboxPage();
      const visit = (record: WriteRequestRecord) => {
        if (record.status === 'pending' && Date.parse(record.expiresAt!) > now) addInboxItem(page, patchInboxItem(record));
      };
      if (this.catalog) {
        let scanned = 0;
        for (const record of this.catalog.pending()) {
          budget.check();
          if (++scanned % 256 === 0) {await new Promise<void>(resolve => setImmediate(resolve)); budget.check();}
          visit(record as WriteRequestRecord);
        }
      }
      else await this.store.visitHistory(budget, visit);
      for (let i = 0; i < page.requests.length; i++) {
        const candidate = page.requests[i];
        const record = await this.store.getObserved(candidate.request_id, budget);
        if (!record || record.status !== 'pending' || JSON.stringify(patchInboxItem(record)) !== JSON.stringify(candidate)) {
          throw new WriteRequestError('WRITE_RECEIPT_PERSIST_FAILED', 'Write-request metadata changed while observing inbox.');
        }
        page.requests[i] = patchInboxItem(record, options.includeFiles);
      }
      budget.check();
      if (this.store.revision !== revision) throw new WriteRequestError('WRITE_RECEIPT_PERSIST_FAILED', 'Write requests changed while observing inbox.');
      return page;
    });
  }

  async observeRequest(id: string, workspaceId: string | undefined, includePatch = false, options: WriteObservationOptions = {}): Promise<WriteRequestDetails> {
    return this.readObserved(options, (budget, now) => observeRequest(this.store, budget, now, id, workspaceId, includePatch));
  }

  async visitHistory(budget: WriteReadBudget, visit: (record: WriteRequestRecord) => void): Promise<void> {
    await this.store.visitHistory(budget, visit);
  }

  historyRevision(): number { return this.store.revision; }
  historyCatalog(): HistoryCatalog | undefined { return this.catalog; }
  historyVersion(check?: () => void): Promise<string> { return this.store.historyVersion(check); }

  async getHistoryRecord(id: string, budget: WriteReadBudget): Promise<WriteRequestRecord | null> {
    return this.store.getObserved(id, budget);
  }

  private async readObserved<T>(options: WriteObservationOptions, read: (budget: WriteReadBudget, now: number) => Promise<T>): Promise<T> {
    const budget = new WriteReadBudget(options.signal, options.timeoutMs);
    try {
      return await this.mutex.run(() => {
        budget.check();
        return read(budget, this.now());
      }, budget.signal);
    } finally {
      budget.close();
    }
  }

  async getRequest(id: string, includePatch = false): Promise<WriteRequestDetails> {
    return this.mutex.run(async () => {
      if (!this.blockedByRollback) await this.expireAndPruneLocked();
      const record = this.requireRequest(id);
      return { ...toReceipt(record), ...(includePatch && record.status === "pending" && record.patch !== undefined ? { patch: record.patch } : {}) };
    });
  }

  private async resolve(workspaceId: string, worktreeId?: string): Promise<ResolvedWriteTarget> {
    try {
      return await this.resolveTarget(workspaceId, worktreeId);
    } catch (error) {
      throw targetError(error);
    }
  }

  private assertWritable(): void {
    if (this.blockedByRollback) {
      throw new WriteRequestError("WRITE_ROLLBACK_FAILED", "Broker writes are blocked after an unresolved rollback.");
    }
  }

  private reserve(target: string): () => void {
    if (!this.reservations) return () => {};
    const release = this.reservations.tryMutation(target);
    if (!release) throw new WriteRequestError("WRITE_TARGET_BUSY", "Target is busy with an agent turn.");
    return release;
  }

  private requireRequest(id: string): WriteRequestRecord {
    const record = this.store.get(id);
    if (!record) throw new WriteRequestError("WRITE_REQUEST_NOT_FOUND", "Write request was not found.");
    if (terminalExpired(record, new Date(this.now()).toISOString())) return terminalRecord(record, 'expired', record.expiresAt!, 'WRITE_REQUEST_EXPIRED');
    return record;
  }

  private underlyingCode(error: unknown): string {
    if (error instanceof WriteRequestError) return error.code;
    return targetError(error).code;
  }

  private persistStale(request: WriteRequestRecord, cause: unknown): never {
    const stale = terminalRecord(request, "stale", new Date(this.now()).toISOString(), this.underlyingCode(cause));
    this.store.update(stale);
    throw new WriteRequestError("WRITE_STALE", "Write request is stale and was not applied.",
      cause instanceof Error ? { cause } : undefined);
  }

  private persistApplyFailure(request: WriteRequestRecord, error: unknown): never {
    const failure = error instanceof WriteRequestError ? error : new WriteRequestError("WRITE_APPLY_FAILED", "Patch application failed.",
      error instanceof Error ? { cause: error } : undefined);
    if (failure.code === "WRITE_STALE") return this.persistStale(request, failure);
    if (failure.code === "WRITE_ROLLBACK_FAILED") this.blockedByRollback = true;
    const failed = terminalRecord(request, "failed", new Date(this.now()).toISOString(), failure.code);
    try {
      this.store.update(failed);
    } catch (error) {
      if (failure.code === "WRITE_ROLLBACK_FAILED") {
        throw new WriteRequestError("WRITE_ROLLBACK_FAILED", "Rollback was unresolved and its failure receipt could not be persisted.",
          { cause: new AggregateError([failure, error], "Rollback and failure-receipt persistence both failed.") });
      }
      throw error;
    }
    throw failure;
  }

  private persistHostFailure(base: WriteRequestRecord, error: unknown): never {
    const failure = error instanceof WriteRequestError ? error : new WriteRequestError("WRITE_APPLY_FAILED", "Patch application failed.",
      error instanceof Error ? { cause: error } : undefined);
    const status = failure.code === "WRITE_STALE" ? "stale" : "failed";
    if (failure.code === "WRITE_ROLLBACK_FAILED") this.blockedByRollback = true;
    try {
      this.store.create(hostReceipt(base, status, this.now(), failure.code));
    } catch (error) {
      if (failure.code === "WRITE_ROLLBACK_FAILED") {
        throw new WriteRequestError("WRITE_ROLLBACK_FAILED", "Rollback was unresolved and its failure receipt could not be persisted.",
          { cause: new AggregateError([failure, error], "Rollback and failure-receipt persistence both failed.") });
      }
      throw error;
    }
    throw failure;
  }

  private async expireAndPruneLocked(rebuildIndex = false, progress?: () => void): Promise<void> {
    const now = this.now();
    const nowIso = new Date(now).toISOString();
    const cutoff = new Date(now - HISTORY_RETENTION_MS).toISOString();
    const candidates: string[] = [];
    const seed: RecordType[] = [];
    if (this.catalog && !rebuildIndex) {
      for (const id of this.catalog.maintenance(now)) {
        candidates.push(id);
        if (candidates.length % 256 === 0) await new Promise<void>(resolve => setImmediate(resolve));
      }
    }
    else await this.store.visitMaintenance(record => {
      if (rebuildIndex) seed.push(compact(record));
      if (terminalExpired(record, nowIso) || terminalReceiptPastRetention(record, cutoff)) candidates.push(record.id);
      progress?.();
    }, rebuildIndex);
    if (rebuildIndex) {
      try { this.catalog = await HistoryCatalog.build(seed, progress); } catch { this.catalog = undefined; }
      this.store.onHistoryChange = (id, record) => {
        try { if (record) this.catalog?.put(record); else this.catalog?.remove(id); }
        catch { this.catalog = undefined; }
      };
    }
    for (const [index, id] of candidates.entries()) {
      const record = this.store.get(id);
      if (!record) throw new WriteRequestError('WRITE_RECEIPT_PERSIST_FAILED', 'Write-request record disappeared during cleanup.');
      if (terminalExpired(record, nowIso)) {
        const expired = terminalRecord(record, "expired", record.expiresAt!, "WRITE_REQUEST_EXPIRED");
        if (terminalReceiptPastRetention(expired, cutoff)) {
          if (!this.store.remove(record.id)) {
            const {patch: _discarded, ...withoutPatch} = expired;
            this.store.update(withoutPatch);
          }
        }
        else this.store.update(expired);
      } else if (terminalReceiptPastRetention(record, cutoff)) {
        this.store.remove(record.id);
      }
      progress?.();
      if (index + 1 < candidates.length) await new Promise<void>(resolve => setImmediate(resolve));
    }
  }
}
