import { randomBytes } from "node:crypto";
import { AppServer, AppServerUncertainError, type AppServerNotification } from "./app-server.js";
import { AgentRequestStore, type AgentRecord, type AgentMetadata, type AgentStatus } from "./store.js";
import type { TargetReservations } from "../broker/target-reservations.js";

const HOUR = 60 * 60 * 1000;
const RETENTION = 30 * 24 * HOUR;
export const MAX_AGENT_RECORDS = 1024;
const MAINTENANCE_BATCH = 4;
type Transport = Pick<AppServer, "initialize" | "request" | "close">;
type Factory = (event: (event: AppServerNotification) => void, closed: () => void) => Transport;
type Model = { id: string; displayName?: string; defaultReasoningEffort?: string; isDefault?: boolean; supportedReasoningEfforts: Array<{ reasoningEffort: string }> };
type ThreadReply = { thread?: { id?: unknown }; modelProvider?: unknown; cwd?: unknown; approvalPolicy?: unknown; sandbox?: { type?: unknown; networkAccess?: unknown; writableRoots?: unknown } };
export type AgentProgress = { phase: 'working' | 'command' | 'file_change' | 'message'; completed_items: number };
type Active = { id: string; release: () => void; client?: Transport; threadId?: string; turnId?: string; nativeObservation?: string; terminal?: { turnId: string; status: AgentStatus; summary?: string }; summary?: { turnId: string; text: string }; progress?: AgentProgress; progressNotifiedAt?: number; progressTimer?: NodeJS.Timeout };

export class AgentRequestError extends Error {
  constructor(public readonly code: string, message: string) { super(message); }
}

/** Broker lifecycle. No method exposed to remote clients can approve a request. */
export class AgentRequestService {
  private active?: Active;
  private maintenance?: NodeJS.Timeout;
  private maintenanceContinuation?: NodeJS.Immediate;
  private closed = false;
  private startsBlocked = false;
  private modelsInFlight?: Promise<Model[]>;
  private readonly factory: Factory;
  constructor(private readonly options: {
    store: AgentRequestStore;
    reservations: TargetReservations;
    resolveTarget: (workspaceId: string, worktreeId?: string) => { root: string };
    now?: () => number;
    factory?: Factory;
    onProgress?: () => void;
  }) { this.factory = options.factory ?? ((event, closed) => AppServer.launch(event, closed)); }

  /** Restore uncertain reservations before registering any mutation endpoints. */
  initialize(): void {
    const claims = this.options.store.list().filter(r => ["starting", "running", "unknown"].includes(r.status) && !r.inactiveVerifiedAt);
    if (claims.length > 1) throw new AgentRequestError("AGENT_RECOVERY_REQUIRED", "Conflicting agent claims require local repair.");
    if (claims.length === 1) {
      const claim = claims[0]!;
      const release = this.options.reservations.tryAgent(claim.targetRoot);
      if (!release) throw new AgentRequestError("AGENT_RECOVERY_REQUIRED", "Agent target reservation could not be restored.");
      this.active = { id: claim.id, release, threadId: claim.threadId, turnId: claim.turnId };
      if (claim.status !== "unknown") {
        const record = this.options.store.get(claim.id);
        if (!record) throw new AgentRequestError("AGENT_RECOVERY_REQUIRED", "Agent recovery record is unavailable.");
        this.options.store.update({ ...record, status: "unknown" });
      }
    }
    this.prune();
  }

  create(input: { workspaceId: string; worktreeId?: string; prompt: string; model: string; effort: string; previousId?: string }): AgentRecord {
    this.prune();
    if (this.options.store.size >= MAX_AGENT_RECORDS) throw new AgentRequestError("AGENT_CAPACITY_REACHED", "Agent request retention capacity reached; try again after records expire.");
    const target = this.options.resolveTarget(input.workspaceId, input.worktreeId);
    const { previousId, ...proposal } = input;
    const previous = previousId ? this.get(previousId) : undefined;
    if (previous && (!previous.threadId || !previous.modelProvider || !(["completed", "failed", "interrupted"].includes(previous.status) || (previous.status === "unknown" && previous.inactiveVerifiedAt)) ||
      previous.workspaceId !== input.workspaceId || previous.worktreeId !== input.worktreeId || previous.targetRoot !== target.root)) {
      throw new AgentRequestError("AGENT_THREAD_UNAVAILABLE", "Previous agent thread is unavailable for this target.");
    }
    const now = (this.options.now ?? Date.now)();
    const record: AgentRecord = { id: `ar_${randomBytes(12).toString("hex")}`, kind: "agent", status: "pending", ...proposal, ...(previous?.threadId ? { threadId: previous.threadId, modelProvider: previous.modelProvider } : {}),
      targetRoot: target.root, createdAt: new Date(now).toISOString(), expiresAt: new Date(now + HOUR).toISOString() };
    this.options.store.create(record);
    this.scheduleMaintenance();
    return structuredClone(record);
  }

  get(id: string): AgentRecord {
    this.status(id);
    const record = this.options.store.get(id);
    if (!record) throw new AgentRequestError("AGENT_NOT_FOUND", "Agent request not found.");
    return this.project(record);
  }

  status(id: string): AgentMetadata {
    const record = this.visible().find(item => item.id === id);
    if (!record) throw new AgentRequestError("AGENT_NOT_FOUND", "Agent request not found.");
    return record;
  }

  list(): AgentMetadata[] { return this.visible(); }
  blockStarts(): void { this.startsBlocked = true; }
  revision(): number { return this.options.store.revision; }
  changes(cursor?: string) { return this.options.store.changes.read(cursor); }

  /** Startup query is advisory: another server cannot prove descendants stopped. */
  async reconcile(): Promise<void> {
    const active = this.active;
    if (!active?.threadId || !active.turnId) return;
    const client = this.factory(() => {}, () => {});
    try {
      await client.initialize(5000);
      const response = await client.request('thread/read', { threadId: active.threadId, includeTurns: true }, 5000) as { thread?: { turns?: Array<{ id?: unknown; status?: unknown }> } };
      const turn = response.thread?.turns?.find(item => item.id === active.turnId);
      if (this.active === active && turn && typeof turn.status === 'string' && ['inProgress', 'completed', 'failed', 'interrupted'].includes(turn.status)) active.nativeObservation = turn.status;
    } catch { /* An unavailable observation never releases the claim. */ }
    finally { client.close(); }
  }

  nativeObservation(id: string): string | undefined { return this.active?.id === id ? this.active.nativeObservation : undefined; }
  progress(id: string): AgentProgress | undefined { return this.active?.id === id && this.active.progress ? { ...this.active.progress } : undefined; }

  models(): Promise<Model[]> {
    if (this.modelsInFlight) return this.modelsInFlight;
    const promise = this.loadModels();
    this.modelsInFlight = promise;
    void promise.finally(() => { if (this.modelsInFlight === promise) this.modelsInFlight = undefined; }).catch(() => {});
    return promise;
  }

  private async loadModels(): Promise<Model[]> {
    const client = this.factory(() => {}, () => {});
    try { await client.initialize(); return await this.fetchModels(client); }
    finally { client.close(); }
  }

  /** Local operator only, after independently verifying no turn remains active. */
  resolveUnknown(id: string): AgentRecord {
    const active = this.active, record = this.get(id);
    if (!active || active.id !== id || record.status !== "unknown") {
      throw new AgentRequestError("AGENT_NOT_UNKNOWN", "Agent request does not need local resolution.");
    }
    const resolved = { ...record, inactiveVerifiedAt: this.timestamp() };
    this.options.store.update(resolved);
    this.active = undefined;
    active.release();
    active.client?.close();
    this.scheduleMaintenance();
    return resolved;
  }

  async interrupt(id: string): Promise<void> {
    const active = this.active;
    if (!active || active.id !== id || !active.client || !active.threadId || !active.turnId || this.get(id).status !== "running") {
      throw new AgentRequestError("AGENT_NOT_RUNNING", "The requested agent turn is not running.");
    }
    await active.client.request("turn/interrupt", { threadId: active.threadId, turnId: active.turnId });
    // Acknowledgement is not a terminal outcome; wait for turn/completed.
  }

  close(): void {
    this.closed = true;
    if (this.maintenance) clearTimeout(this.maintenance);
    if (this.maintenanceContinuation) clearImmediate(this.maintenanceContinuation);
    const active = this.active;
    if (active) { this.markUnknown(active); active.client?.close(); }
  }

  reject(id: string): AgentRecord {
    const record = this.pending(id);
    const rejected: AgentRecord = { ...record, status: "rejected", resolvedAt: this.timestamp() };
    this.options.store.update(rejected);
    this.prune();
    return rejected;
  }

  async approve(id: string): Promise<AgentRecord> {
    if (this.startsBlocked) throw new AgentRequestError("AGENT_RECOVERY_REQUIRED", "Command recovery is unavailable; agent starts are blocked.");
    const pending = this.pending(id);
    if (this.options.resolveTarget(pending.workspaceId, pending.worktreeId).root !== pending.targetRoot) {
      throw new AgentRequestError("AGENT_TARGET_CHANGED", "Agent target changed.");
    }
    const release = this.options.reservations.tryAgent(pending.targetRoot);
    if (!release) throw new AgentRequestError("AGENT_BUSY", "Agent or target is busy.");
    const active: Active = { id, release, threadId: pending.threadId };
    this.active = active;
    try { this.options.store.update({ ...pending, status: "starting" }); }
    catch (error) { this.active = undefined; release(); throw error; }
    let turnAttempted = false;
    try {
      const client = this.factory(event => this.observe(active, event), () => this.disconnected(active));
      active.client = client;
      await client.initialize();
      const models = await this.fetchModels(client);
      if (!models.some(m => m.id === pending.model && m.supportedReasoningEfforts.some(e => e.reasoningEffort === pending.effort))) {
        throw new AgentRequestError("AGENT_MODEL_INVALID", "Model or effort is unavailable.");
      }
      const args = { cwd: pending.targetRoot, model: pending.model, sandbox: "workspace-write", approvalPolicy: "never" };
      if (pending.threadId) {
        const resumed = await client.request("thread/resume", { ...args, threadId: pending.threadId, modelProvider: pending.modelProvider }) as ThreadReply;
        this.validateThread(resumed, pending.targetRoot);
        if (!pending.modelProvider || resumed.modelProvider !== pending.modelProvider) throw new AgentRequestError("AGENT_PROVIDER_CHANGED", "Codex provider changed.");
      } else {
        const started = await client.request("thread/start", args) as ThreadReply;
        this.validateThread(started, pending.targetRoot);
        if (typeof started.thread?.id !== "string" || !started.thread.id || typeof started.modelProvider !== "string" || !started.modelProvider) throw new Error("Invalid thread response.");
        active.threadId = started.thread.id;
        this.options.store.update({ ...this.get(id), threadId: active.threadId, modelProvider: started.modelProvider });
      }
      turnAttempted = true;
      const turn = await client.request("turn/start", { threadId: active.threadId, model: pending.model, effort: pending.effort,
        sandboxPolicy: { type: "workspaceWrite", networkAccess: false }, approvalPolicy: "never", input: [{ type: "text", text: pending.prompt }] }) as { turn?: { id?: unknown } };
      if (typeof turn.turn?.id !== "string" || !turn.turn.id) throw new AppServerUncertainError();
      active.turnId = turn.turn.id;
      if (this.get(id).status === "unknown") throw new AppServerUncertainError();
      this.options.store.update({ ...this.get(id), status: "running", turnId: active.turnId });
      if (active.terminal?.turnId === active.turnId) this.finish(active, active.terminal.status, active.terminal.summary);
      return this.get(id);
    } catch (error) {
      if (this.active === active) {
        if (turnAttempted) this.markUnknown(active);
        else this.finish(active, "failed");
      }
      throw error;
    }
  }

  private pending(id: string): AgentRecord {
    const record = this.options.store.get(id);
    if (!record) throw new AgentRequestError("AGENT_NOT_FOUND", "Agent request not found.");
    if (record.status === "expired") throw new AgentRequestError("AGENT_EXPIRED", "Agent request expired.");
    if (record.status !== "pending") throw new AgentRequestError("AGENT_NOT_PENDING", "Agent request is not pending.");
    if (Date.parse(record.expiresAt) <= (this.options.now ?? Date.now)()) {
      this.options.store.update({ ...record, status: "expired", resolvedAt: record.expiresAt });
      throw new AgentRequestError("AGENT_EXPIRED", "Agent request expired.");
    }
    return record;
  }
  private timestamp(): string { return new Date((this.options.now ?? Date.now)()).toISOString(); }

  private validateThread(reply: ThreadReply, root: string): void {
    if (reply.cwd !== root || reply.approvalPolicy !== "never" || reply.sandbox?.type !== "workspaceWrite" ||
      reply.sandbox.networkAccess !== false || !Array.isArray(reply.sandbox.writableRoots) || reply.sandbox.writableRoots.length !== 0) {
      throw new AgentRequestError("AGENT_POLICY_UNAVAILABLE", "Codex could not confirm the required target and sandbox policy.");
    }
  }

  private project<T extends AgentMetadata>(record: T): T {
    if (record.status === "pending" && Date.parse(record.expiresAt) <= (this.options.now ?? Date.now)()) {
      return { ...record, status: "expired", resolvedAt: record.expiresAt } as T;
    }
    return record;
  }

  private groups(): AgentMetadata[][] {
    const groups = new Map<string, AgentMetadata[]>();
    for (const stored of this.options.store.list()) {
      const record = this.project(stored), key = record.threadId ?? record.id;
      const group = groups.get(key) ?? [];
      group.push(record); groups.set(key, group);
    }
    return [...groups.values()];
  }

  private cutoff(group: AgentMetadata[]): number | undefined {
    const times = group.map(record => record.resolvedAt ?? record.inactiveVerifiedAt);
    return times.some(value => value === undefined) ? undefined : times.reduce((latest, value) => Math.max(latest, Date.parse(value!)), 0) + RETENTION;
  }

  /** Observation never exposes a group past its retention cutoff. */
  private visible(): AgentMetadata[] {
    const now = (this.options.now ?? Date.now)();
    return this.groups().filter(group => { const cutoff = this.cutoff(group); return cutoff === undefined || cutoff > now; }).flat();
  }

  /** Prune a whole native thread group only after its most recent resolution. */
  private prune(): void {
    const now = (this.options.now ?? Date.now)(), groups = new Map<string, AgentMetadata[]>();
    let processed = 0, more = false;
    for (const stored of this.options.store.list()) {
      const record = this.project(stored);
      if (stored.status !== record.status) {
        if (processed >= MAINTENANCE_BATCH) more = true;
        else {
          const full = this.options.store.get(stored.id);
          if (!full) throw new Error('Agent state unavailable.');
          this.options.store.update(this.project(full)); processed++;
        }
      }
      const key = record.threadId ?? record.id;
      const group = groups.get(key) ?? [];
      group.push(record);
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      const cutoff = this.cutoff(group);
      if (cutoff !== undefined && cutoff <= now) for (const record of group) {
        if (processed >= MAINTENANCE_BATCH) more = true;
        else { this.options.store.remove(record.id); processed++; }
      }
    }
    if (more) this.scheduleContinuation();
    else {
      if (this.maintenanceContinuation) { clearImmediate(this.maintenanceContinuation); this.maintenanceContinuation = undefined; }
      this.scheduleMaintenance();
    }
  }

  private scheduleContinuation(): void {
    if (this.closed || this.maintenanceContinuation) return;
    if (this.maintenance) { clearTimeout(this.maintenance); this.maintenance = undefined; }
    this.maintenanceContinuation = setImmediate(() => { this.maintenanceContinuation = undefined; this.runMaintenance(); });
    this.maintenanceContinuation.unref();
  }

  private scheduleMaintenance(): void {
    if (this.maintenanceContinuation) return;
    if (this.maintenance) clearTimeout(this.maintenance);
    if (this.closed) return;
    const now = (this.options.now ?? Date.now)();
    let next = Infinity;
    // Use stored pending states here: projected expired states must still be persisted.
    for (const record of this.options.store.list()) if (record.status === 'pending') next = Math.min(next, Date.parse(record.expiresAt));
    for (const group of this.groups()) {
      next = Math.min(next, this.cutoff(group) ?? Infinity);
    }
    if (!Number.isFinite(next)) return;
    this.maintenance = setTimeout(() => this.runMaintenance(), Math.max(1, Math.min(2_147_483_647, next - now)));
    this.maintenance.unref();
  }

  private runMaintenance(): void {
    if (this.closed) return;
    try { this.prune(); }
    catch { this.maintenance = setTimeout(() => this.runMaintenance(), 60_000); this.maintenance.unref(); }
  }

  private async fetchModels(client: Transport): Promise<Model[]> {
    const models: Model[] = [], seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const result = await client.request("model/list", { limit: 100, ...(cursor ? { cursor } : {}) }) as { data?: unknown; nextCursor?: unknown };
      if (!Array.isArray(result.data)) throw new Error("Invalid model list.");
      for (const entry of result.data) {
        if (!entry || typeof entry.id !== "string" || !Array.isArray(entry.supportedReasoningEfforts) ||
          entry.supportedReasoningEfforts.some((effort: { reasoningEffort?: unknown }) => typeof effort?.reasoningEffort !== "string")) throw new Error("Invalid model list.");
        models.push({ id: entry.id, ...(typeof entry.displayName === 'string' ? { displayName: entry.displayName } : {}),
          ...(typeof entry.defaultReasoningEffort === 'string' ? { defaultReasoningEffort: entry.defaultReasoningEffort } : {}),
          ...(typeof entry.isDefault === 'boolean' ? { isDefault: entry.isDefault } : {}),
          supportedReasoningEfforts: entry.supportedReasoningEfforts.map((e: { reasoningEffort: string }) => ({ reasoningEffort: e.reasoningEffort })) });
      }
      if (!result.nextCursor) return models;
      if (typeof result.nextCursor !== "string" || seen.has(result.nextCursor)) throw new Error("Invalid model pagination.");
      cursor = result.nextCursor;
      seen.add(cursor);
    }
    throw new Error("Model list exceeds the supported limit.");
  }

  private observe(active: Active, event: AppServerNotification): void {
    if (this.active !== active || !event.params || typeof event.params !== "object") return;
    const p = event.params as { threadId?: unknown; turnId?: unknown; turn?: { id?: unknown; status?: unknown }; item?: { type?: unknown; text?: unknown } };
    if (p.threadId !== active.threadId) return;
    if (active.turnId && p.turnId === active.turnId && (event.method === 'item/started' || event.method === 'item/completed')) {
      const phase: AgentProgress['phase'] = p.item?.type === 'commandExecution' ? 'command' : p.item?.type === 'fileChange' ? 'file_change' : p.item?.type === 'agentMessage' ? 'message' : 'working';
      active.progress = { phase, completed_items: Math.min(9999, (active.progress?.completed_items ?? 0) + (event.method === 'item/completed' ? 1 : 0)) };
      const now = (this.options.now ?? Date.now)();
      const notify = () => {
        active.progressTimer = undefined;
        if (this.active !== active || !active.progress) return;
        active.progressNotifiedAt = (this.options.now ?? Date.now)();
        try { this.options.onProgress?.(); } catch { /* advisory only */ }
      };
      if (active.progressNotifiedAt === undefined || now - active.progressNotifiedAt >= 1000) {
        if (active.progressTimer) clearTimeout(active.progressTimer);
        notify();
      } else if (!active.progressTimer) {
        active.progressTimer = setTimeout(notify, Math.max(1, 1000 - (now - active.progressNotifiedAt)));
        active.progressTimer.unref();
      }
    }
    if (event.method === "item/completed" && typeof p.turnId === "string" && (!active.turnId || p.turnId === active.turnId) && p.item?.type === "agentMessage" && typeof p.item.text === "string") {
      active.summary = { turnId: p.turnId, text: Buffer.from(p.item.text).subarray(0, 8192).toString("utf8").replace(/\uFFFD$/, "") };
    }
    if (event.method !== "turn/completed" || !p.turn || typeof p.turn.id !== "string") return;
    if (active.turnId && p.turn.id !== active.turnId) return;
    if (!["completed", "interrupted", "failed"].includes(String(p.turn.status))) { this.markUnknown(active); return; }
    const status: AgentStatus = p.turn.status as "completed" | "interrupted" | "failed";
    const summary = active.summary?.turnId === p.turn.id ? active.summary.text : undefined;
    active.terminal = { turnId: p.turn.id, status, summary };
    if (active.turnId) this.finish(active, status, summary);
  }
  private disconnected(active: Active): void { if (this.active === active) this.markUnknown(active); }
  private markUnknown(active: Active): void {
    if (active.progressTimer) { clearTimeout(active.progressTimer); active.progressTimer = undefined; }
    active.progress = undefined;
    try { this.options.store.update({ ...this.get(active.id), status: "unknown" }); } catch { /* retain reservation */ }
  }
  private finish(active: Active, status: AgentStatus, summary?: string): void {
    if (this.active !== active) return;
    if (active.progressTimer) { clearTimeout(active.progressTimer); active.progressTimer = undefined; }
    try { this.options.store.update({ ...this.get(active.id), status, resolvedAt: this.timestamp(), ...(summary ? { summary } : {}) }); }
    catch { this.markUnknown(active); return; }
    this.active = undefined;
    active.release();
    active.client?.close();
    this.prune();
  }
}
