import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TargetReservations } from "../src/broker/target-reservations.js";
import { AgentRequestService } from "../src/agent-requests/service.js";
import { AgentRequestStore } from "../src/agent-requests/store.js";
import { Workspace } from "../src/workspace/manager.js";
import { WriteRequestService } from "../src/write-requests/service.js";
import { WriteRequestStore } from "../src/write-requests/store.js";
import { CommandRequestService } from "../src/command-requests/service.js";
import { CommandRequestStore } from "../src/command-requests/store.js";
import { cleanup, makeTmpDir } from "./helpers.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) cleanup(dir); });
function temporary(name: string): string { const dir = makeTmpDir(name); dirs.push(dir); return dir; }

describe("agent and existing mutation reservations", () => {
  it.each(["patch", "command"] as const)("blocks a competing %s while the agent is starting", async kind => {
    const root = temporary("agent-race-workspace"), state = temporary("agent-race-state");
    fs.writeFileSync(path.join(root, "file.txt"), "before\n");
    const workspace = new Workspace(root), reservations = new TargetReservations();
    let releaseInitialization!: () => void;
    const gate = new Promise<void>(resolve => { releaseInitialization = resolve; });
    const agent = new AgentRequestService({ store: new AgentRequestStore(state), reservations,
      resolveTarget: () => ({ root: workspace.root }),
      factory: () => ({ initialize: async () => { await gate; throw new Error("synthetic startup stop"); },
        close: () => {}, request: async () => ({}) }) });
    agent.initialize();
    const writes = new WriteRequestService({ store: new WriteRequestStore(state), resolveTarget: id => ({ workspace, workspaceId: id }), protectedRoots: [state], reservations });
    const commands = new CommandRequestService({ store: new CommandRequestStore(state), resolveTarget: id => ({ workspace, workspaceId: id }), reservations });
    await commands.initialize();
    try {
      const competing = kind === "patch"
        ? await writes.createManualRequest({ workspaceId: "ws", patch: "--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-before\n+after\n" })
        : await commands.create({ workspaceId: "ws", argv: [process.execPath, "-e", "process.exit(0)"], reason: "synthetic" });
      const request = agent.create({ workspaceId: "ws", prompt: "synthetic", model: "luna", effort: "low" });
      const starting = agent.approve(request.id);
      const attempt = kind === "patch" ? writes.approveManualRequest(competing.id) : commands.approve(competing.id);
      await expect(attempt).rejects.toMatchObject({ code: kind === "patch" ? "WRITE_TARGET_BUSY" : "COMMAND_BUSY" });
      expect(fs.readFileSync(path.join(root, "file.txt"), "utf8")).toBe("before\n");
      expect(kind === "patch" ? (await writes.getRequest(competing.id)).status : commands.get(competing.id).status).toBe("pending");
      releaseInitialization();
      await expect(starting).rejects.toThrow("synthetic startup stop");
    } finally {
      releaseInitialization();
      agent.close();
      await commands.close();
    }
  });

  it("rejects a patch while an agent owns its target without consuming the pending request", async () => {
    const root = temporary("reservation-workspace"), state = temporary("reservation-state");
    fs.writeFileSync(path.join(root, "file.txt"), "before\n");
    const workspace = new Workspace(root), reservations = new TargetReservations();
    const service = new WriteRequestService({ store: new WriteRequestStore(state), resolveTarget: id => ({ workspace, workspaceId: id }), protectedRoots: [state], reservations });
    const request = await service.createManualRequest({ workspaceId: "ws", patch: "--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-before\n+after\n" });
    const release = reservations.tryAgent(workspace.root)!;
    await expect(service.approveManualRequest(request.id)).rejects.toMatchObject({ code: "WRITE_TARGET_BUSY" });
    expect((await service.getRequest(request.id)).status).toBe("pending");
    expect(fs.readFileSync(path.join(root, "file.txt"), "utf8")).toBe("before\n");
    release();
    expect((await service.approveManualRequest(request.id)).status).toBe("applied");
  });

  it("holds a running command reservation and leaves a busy request pending", async () => {
    const root = temporary("reservation-workspace"), state = temporary("reservation-state");
    const workspace = new Workspace(root), reservations = new TargetReservations();
    const service = new CommandRequestService({ store: new CommandRequestStore(state), resolveTarget: id => ({ workspace, workspaceId: id }), reservations });
    await service.initialize();
    try {
      const request = await service.create({ workspaceId: "ws", argv: [process.execPath, "-e", "setTimeout(() => {}, 150)"], reason: "synthetic" });
      const release = reservations.tryAgent(workspace.root)!;
      await expect(service.approve(request.id)).rejects.toMatchObject({ code: "COMMAND_BUSY" });
      expect(service.get(request.id).status).toBe("pending");
      release();
      await service.approve(request.id);
      expect(reservations.tryAgent(workspace.root)).toBeUndefined();
      await vi.waitFor(() => expect(service.get(request.id).status).toBe("completed"), { timeout: 5000 });
      const agent = reservations.tryAgent(workspace.root);
      expect(agent).toBeTypeOf("function");
      agent!();
    } finally { await service.close(); }
  });
});
