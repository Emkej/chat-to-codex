import { describe, expect, it, vi } from "vitest";
import { AgentRequestService } from "../src/agent-requests/service.js";
import { AgentRequestStore } from "../src/agent-requests/store.js";
import { TargetReservations } from "../src/broker/target-reservations.js";
import { AppServerUncertainError, type AppServerNotification } from "../src/agent-requests/app-server.js";
import { makeTmpDir } from "./helpers.js";

function fixture(uncertain = false, unsafeSandbox = false, onProgress?: () => void, resolveTarget = () => ({ root: "/workspace" })) {
  const store = new AgentRequestStore(makeTmpDir("agent-lifecycle"));
  const reservations = new TargetReservations();
  let emit!: (event: AppServerNotification) => void;
  const calls: string[] = [];
  const service = new AgentRequestService({ store, reservations, resolveTarget, onProgress,
    factory: callback => {
      emit = callback;
      return { initialize: async () => {}, close: () => {}, request: async method => {
        calls.push(method);
        if (method === "model/list") return { data: [{ id: "luna", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }] };
        if (method === "thread/start" || method === "thread/resume") return { thread: { id: "thread" }, modelProvider: "openai", cwd: "/workspace", approvalPolicy: "never", sandbox: { type: "workspaceWrite", networkAccess: unsafeSandbox, writableRoots: [] } };
        if (method === "turn/start") {
          expect(store.list()[0]).toMatchObject({ status: "starting", threadId: "thread" });
          if (uncertain) throw new AppServerUncertainError();
          return { turn: { id: "turn" } };
        }
        return {};
      } };
    } });
  service.initialize();
  const create = () => service.create({ workspaceId: "ws", prompt: "synthetic", model: "luna", effort: "low" });
  return { service, store, reservations, create, calls, emit: (event: AppServerNotification) => emit(event) };
}

describe("agent lifecycle", () => {
  it("does not start during proposal, claims before execution and completes only on the matching event", async () => {
    const f = fixture(), request = f.create();
    expect(f.calls).toEqual([]);
    const [first, second] = await Promise.allSettled([f.service.approve(request.id), f.service.approve(request.id)]);
    expect(first.status).toBe("fulfilled");
    expect(second.status).toBe("rejected");
    expect(f.calls.filter(x => x === "turn/start")).toHaveLength(1);
    expect(f.reservations.tryMutation("/workspace")).toBeUndefined();
    f.emit({ method: "turn/completed", params: { threadId: "thread", turn: { id: "other", status: "completed" } } });
    expect(f.service.get(request.id).status).toBe("running");
    f.emit({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "completed" } } });
    expect(f.service.get(request.id).status).toBe("completed");
    expect(f.reservations.tryMutation("/workspace")).toBeTypeOf("function");
  });

  it("holds the target after an ambiguous start and restores the claim on restart", async () => {
    const f = fixture(true), request = f.create();
    await expect(f.service.approve(request.id)).rejects.toBeInstanceOf(AppServerUncertainError);
    expect(f.service.get(request.id).status).toBe("unknown");
    expect(f.reservations.tryMutation("/workspace")).toBeUndefined();
    const restored = new TargetReservations();
    const service = new AgentRequestService({ store: f.store, reservations: restored, resolveTarget: () => ({ root: "/workspace" }) });
    service.initialize();
    expect(restored.tryMutation("/workspace")).toBeUndefined();
    expect(() => service.reject(request.id)).toThrow();
    expect(service.resolveUnknown(request.id)).toMatchObject({ status: "unknown", inactiveVerifiedAt: expect.any(String) });
    const followup = service.create({ workspaceId: 'ws', previousId: request.id, prompt: 'followup', model: 'luna', effort: 'low' });
    expect(followup).toMatchObject({ status: 'pending', threadId: 'thread', modelProvider: 'openai' });
    const restarted = new TargetReservations();
    new AgentRequestService({ store: f.store, reservations: restarted, resolveTarget: () => ({ root: "/workspace" }) }).initialize();
    expect(restarted.tryMutation("/workspace")).toBeTypeOf("function");
  });

  it("interrupt acknowledgement does not claim a terminal outcome", async () => {
    const f = fixture(), request = f.create();
    await f.service.approve(request.id);
    await f.service.interrupt(request.id);
    expect(f.calls).toContain("turn/interrupt");
    expect(f.service.get(request.id).status).toBe("running");
    f.emit({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "interrupted" } } });
    expect(f.service.get(request.id).status).toBe("interrupted");
  });

  it("reports bounded non-sensitive progress only for the active turn", async () => {
    const f = fixture(), request = f.create();
    await f.service.approve(request.id);
    f.emit({ method: 'item/completed', params: { threadId: 'thread', turnId: 'other', item: { type: 'commandExecution', text: 'secret' } } });
    expect(f.service.progress(request.id)).toBeUndefined();
    f.emit({ method: 'item/completed', params: { threadId: 'thread', turnId: 'turn', item: { type: 'commandExecution', text: 'secret' } } });
    expect(f.service.progress(request.id)).toEqual({ phase: 'command', completed_items: 1 });
    expect(JSON.stringify(f.service.progress(request.id))).not.toContain('secret');
  });

  it("sends a trailing progress invalidation and cancels it on completion", async () => {
    vi.useFakeTimers();
    try {
      const onProgress = vi.fn(), f = fixture(false, false, onProgress), request = f.create();
      await f.service.approve(request.id);
      const event = { method: 'item/started', params: { threadId: 'thread', turnId: 'turn', item: { type: 'commandExecution' } } };
      f.emit(event); f.emit(event);
      expect(onProgress).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1000);
      expect(onProgress).toHaveBeenCalledTimes(2);
      f.emit(event);
      f.emit({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } } });
      vi.advanceTimersByTime(1000);
      expect(onProgress).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it("shares concurrent model discovery without starting multiple transports", async () => {
    const f = fixture();
    await Promise.all([f.service.models(), f.service.models(), f.service.models()]);
    expect(f.calls.filter(method => method === 'model/list')).toHaveLength(1);
    await f.service.models();
    expect(f.calls.filter(method => method === 'model/list')).toHaveLength(2);
  });

  it.each([
    { model: "unavailable", effort: "low" },
    { model: "luna", effort: "unavailable" },
  ])("rejects unsupported model or effort before starting a thread: $model / $effort", async selection => {
    const f = fixture();
    const request = f.service.create({ workspaceId: "ws", prompt: "synthetic", ...selection });
    await expect(f.service.approve(request.id)).rejects.toMatchObject({ code: "AGENT_MODEL_INVALID" });
    expect(f.calls).not.toContain("thread/start");
    expect(f.calls).not.toContain("turn/start");
    expect(f.service.get(request.id).status).toBe("failed");
    const release = f.reservations.tryMutation("/workspace");
    expect(release).toBeTypeOf("function");
    release!();
    f.service.close();
  });

  it("fails closed before turn/start when the returned sandbox policy is unsafe", async () => {
    const f = fixture(false, true), request = f.create();
    await expect(f.service.approve(request.id)).rejects.toMatchObject({ code: "AGENT_POLICY_UNAVAILABLE" });
    expect(f.calls).not.toContain("turn/start");
    expect(f.service.get(request.id).status).toBe("failed");
    expect(f.reservations.tryMutation("/workspace")).toBeTypeOf("function");
  });

  it("blocks agent starts when command recovery is unavailable", async () => {
    const f = fixture(), request = f.create();
    f.service.blockStarts();
    await expect(f.service.approve(request.id)).rejects.toMatchObject({ code: "AGENT_RECOVERY_REQUIRED" });
    expect(f.calls).toEqual([]);
    expect(f.service.get(request.id).status).toBe("pending");
  });

  it("rejects new proposals at the retention capacity without evicting records", () => {
    const f = fixture(), existing = f.create();
    vi.spyOn(f.store, 'size', 'get').mockReturnValue(1024);
    expect(() => f.create()).toThrowError(expect.objectContaining({ code: 'AGENT_CAPACITY_REACHED' }));
    expect(f.service.get(existing.id).status).toBe('pending');
  });

  it("rejects an unknown or changed target without starting an agent", async () => {
    let root: string | undefined = "/workspace";
    const f = fixture(false, false, undefined, () => {
      if (!root) throw new Error("Unknown target");
      return { root };
    });
    const request = f.create();
    root = "/different-workspace";
    await expect(f.service.approve(request.id)).rejects.toMatchObject({ code: "AGENT_TARGET_CHANGED" });
    root = undefined;
    expect(() => f.create()).toThrow("Unknown target");
    expect(f.calls).toEqual([]);
    expect(f.service.get(request.id).status).toBe("pending");
    f.service.close();
  });

  it("observes a known native turn on restart without treating the snapshot as proof of inactivity", async () => {
    const f = fixture(), request = f.create();
    f.store.update({ ...request, status: 'starting', threadId: 'thread', modelProvider: 'openai' });
    f.store.update({ ...f.store.get(request.id)!, status: 'running', turnId: 'turn' });
    const reservations = new TargetReservations();
    const recovered = new AgentRequestService({ store: f.store, reservations, resolveTarget: () => ({ root: '/workspace' }),
      factory: () => ({ initialize: async () => {}, close: () => {}, request: async method => method === 'thread/read' ? { thread: { turns: [{ id: 'turn', status: 'completed' }] } } : {} }) });
    recovered.initialize();
    await recovered.reconcile();
    expect(recovered.nativeObservation(request.id)).toBe('completed');
    expect(recovered.get(request.id).status).toBe('unknown');
    expect(reservations.tryMutation('/workspace')).toBeUndefined();
    recovered.close(); f.service.close();
  });

  it("never starts rejected or expired requests", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture(), rejected = f.create();
      f.service.reject(rejected.id);
      await expect(f.service.approve(rejected.id)).rejects.toMatchObject({ code: "AGENT_NOT_PENDING" });
      const expired = f.create();
      vi.advanceTimersByTime(60 * 60 * 1000);
      expect(f.service.get(expired.id).status).toBe("expired");
      await expect(f.service.approve(expired.id)).rejects.toMatchObject({ code: "AGENT_EXPIRED" });
      expect(f.calls).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it("retains native thread mappings until 30 days after their latest turn resolves", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture(), first = f.create();
      await f.service.approve(first.id);
      f.emit({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "completed" } } });
      vi.advanceTimersByTime(29 * 24 * 60 * 60 * 1000);
      const followup = f.service.create({ workspaceId: "ws", previousId: first.id, prompt: "followup", model: "luna", effort: "low" });
      vi.advanceTimersByTime(2 * 24 * 60 * 60 * 1000);
      f.create(); // Maintenance expires the follow-up and keeps the group.
      expect(f.service.get(first.id).status).toBe("completed");
      expect(f.service.get(followup.id).status).toBe("expired");
      vi.advanceTimersByTime(29 * 24 * 60 * 60 * 1000);
      f.create();
      expect(() => f.service.get(first.id)).toThrow();
      expect(() => f.service.get(followup.id)).toThrow();
    } finally { vi.useRealTimers(); }
  });

  it("prunes an idle terminal record at its retention cutoff without another request", () => {
    vi.useFakeTimers();
    try {
      const f = fixture(), request = f.create();
      f.service.reject(request.id);
      vi.advanceTimersByTime(30 * 24 * 60 * 60 * 1000);
      expect(f.store.get(request.id)).toBeNull();
      expect(() => f.service.get(request.id)).toThrow();
      f.service.close();
    } finally { vi.useRealTimers(); }
  });

  it('expires records in bounded slices while all expired approvals fail immediately', async () => {
    let now = Date.now();
    const store = new AgentRequestStore(makeTmpDir('agent-maintenance-slices'));
    const service = new AgentRequestService({ store, reservations: new TargetReservations(), resolveTarget: () => ({ root: '/workspace' }), now: () => now });
    service.initialize();
    const records = Array.from({ length: 17 }, () => service.create({ workspaceId: 'ws', prompt: 'test', model: 'luna', effort: 'low' }));
    const update = vi.spyOn(store, 'update');
    now += 60 * 60 * 1000 + 1;
    service.create({ workspaceId: 'ws', prompt: 'new', model: 'luna', effort: 'low' });
    expect(update).toHaveBeenCalledTimes(4);
    expect(records.every(record => service.status(record.id).status === 'expired')).toBe(true);
    await expect(service.approve(records[16]!.id)).rejects.toMatchObject({ code: 'AGENT_EXPIRED' });
    await vi.waitFor(() => expect(store.list().filter(record => record.status === 'expired')).toHaveLength(17));
    service.close();
  });

  it('persists expiration when the deadline passes between pruning and rescheduling', () => {
    vi.useFakeTimers();
    try {
      let now = Date.now();
      const store = new AgentRequestStore(makeTmpDir('agent-maintenance-race'));
      const service = new AgentRequestService({ store, reservations: new TargetReservations(), resolveTarget: () => ({ root: '/workspace' }), now: () => now });
      service.initialize();
      const first = service.create({ workspaceId: 'ws', prompt: 'first', model: 'luna', effort: 'low' });
      now = Date.parse(first.expiresAt) - 1;
      const original = store.create.bind(store);
      vi.spyOn(store, 'create').mockImplementation(record => { original(record); now += 2; });
      service.create({ workspaceId: 'ws', prompt: 'second', model: 'luna', effort: 'low' });
      expect(store.get(first.id)?.status).toBe('pending');
      vi.advanceTimersByTime(1);
      expect(store.get(first.id)?.status).toBe('expired');
      service.close();
    } finally { vi.useRealTimers(); }
  });

  it("keeps retrying failed expiry cleanup while hiding the expired record", () => {
    vi.useFakeTimers();
    try {
      const f = fixture(), request = f.create();
      f.service.reject(request.id);
      const remove = vi.spyOn(f.store, 'remove').mockImplementationOnce(() => { throw new Error('disk'); }).mockImplementationOnce(() => { throw new Error('disk'); });
      vi.advanceTimersByTime(30 * 24 * 60 * 60 * 1000);
      expect(() => f.service.get(request.id)).toThrow();
      expect(remove).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(60_000);
      expect(remove).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(60_000);
      expect(remove).toHaveBeenCalledTimes(3);
      expect(f.store.get(request.id)).toBeNull();
      f.service.close();
    } finally { vi.useRealTimers(); }
  });
});
