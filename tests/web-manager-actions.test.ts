import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { startBroker } from "../src/broker/server.js";
import { WebPatchActions } from "../src/web-manager/actions.js";
import { randomUUID } from "node:crypto";
import type { WriteRequestService } from "../src/write-requests/service.js";
import { WriteRequestStore } from "../src/write-requests/store.js";

describe("web patch delegation", () => {
  it("uses the broker lifecycle for exact IDs, revalidation and duplicate rejection", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-web-actions-"));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-web-target-"));
    const broker = await startBroker({ stateDir, port: 0, persistRuntime: false });
    try {
      fs.writeFileSync(path.join(root, "file.txt"), "before\n");
      const workspaceId = broker.registry.register({ root }).id;
      const request = await broker.writeRequests!.createManualRequest({ workspaceId, patch: "--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-before\n+after\n" });
      const actions = new WebPatchActions(broker.writeRequests!);
      await expect(actions.dispatch("cr_" + "a".repeat(24), "approve", randomUUID())).rejects.toThrow();
      const attempt = randomUUID();
      expect(await actions.dispatch(request.id, "approve", attempt)).toMatchObject({ request_id: request.id, status: "applied" });
      expect(fs.readFileSync(path.join(root, "file.txt"), "utf8")).toBe("after\n");
      await expect(actions.dispatch(request.id, "approve", attempt)).rejects.toThrow("Attempt unavailable");
      await expect(actions.dispatch(request.id, "approve", randomUUID())).rejects.toThrow();
      const stale = await broker.writeRequests!.createManualRequest({ workspaceId, patch: "--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-after\n+later\n" });
      fs.writeFileSync(path.join(root, "file.txt"), "external\n");
      await expect(actions.dispatch(stale.id, "approve", randomUUID())).rejects.toThrow();
      expect(fs.readFileSync(path.join(root, "file.txt"), "utf8")).toBe("external\n");
      expect((await broker.writeRequests!.observeRequest(stale.id, workspaceId)).status).toBe("stale");
      const rejected = await broker.writeRequests!.createManualRequest({ workspaceId, patch: "--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-external\n+later\n" });
      expect(await actions.dispatch(rejected.id, "reject", randomUUID())).toMatchObject({ request_id: rejected.id, status: "rejected" });
      expect((await broker.writeRequests!.observeRequest(rejected.id, workspaceId)).status).toBe("rejected");
      expect(fs.readFileSync(path.join(root, "file.txt"), "utf8")).toBe("external\n");
      await expect(actions.dispatch(rejected.id, "approve", randomUUID())).rejects.toThrow();
      const expired = await broker.writeRequests!.createManualRequest({ workspaceId, patch: "--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-external\n+later\n" });
      const store = new WriteRequestStore(stateDir);
      store.update({ ...store.get(expired.id)!, expiresAt: new Date(Date.now() - 60_000).toISOString() });
      await expect(actions.dispatch(expired.id, "approve", randomUUID())).rejects.toThrow("expired");
      expect((await broker.writeRequests!.observeRequest(expired.id, workspaceId)).status).toBe("expired");
      expect(fs.readFileSync(path.join(root, "file.txt"), "utf8")).toBe("external\n");
    } finally { await broker.close(); fs.rmSync(stateDir, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("rejects replay while the first dispatch is in flight and after failure", async () => {
    let finish!: (value: never) => void;
    const pending = new Promise<never>((resolve) => { finish = resolve; });
    const approveManualRequest = vi.fn(() => pending);
    const actions = new WebPatchActions({ approveManualRequest } as unknown as WriteRequestService);
    const id = "wr_" + "a".repeat(24), attempt = randomUUID();
    const first = actions.dispatch(id, "approve", attempt);
    await expect(actions.dispatch(id, "approve", attempt)).rejects.toThrow("Attempt unavailable");
    expect(approveManualRequest).toHaveBeenCalledOnce();
    finish(undefined as never);
    await expect(first).rejects.toThrow();
    await expect(actions.dispatch(id, "approve", attempt)).rejects.toThrow("Attempt unavailable");
  });
  it("retains in-flight attempts and expires completed attempts only after the guard interval", async () => {
    vi.useFakeTimers();
    try {
      let finish!: () => void;
      const pending = new Promise<never>((_resolve, reject) => { finish = () => reject(new Error("dispatch failed")); });
      const approveManualRequest = vi.fn(() => pending);
      const actions = new WebPatchActions({ approveManualRequest } as unknown as WriteRequestService);
      const id = "wr_" + "b".repeat(24), attempt = randomUUID();
      const first = actions.dispatch(id, "approve", attempt);
      vi.advanceTimersByTime(11 * 60_000);
      await expect(actions.dispatch(id, "approve", attempt)).rejects.toThrow("Attempt unavailable");
      finish();
      await expect(first).rejects.toThrow("dispatch failed");
      vi.advanceTimersByTime(10 * 60_000 - 1);
      await expect(actions.dispatch(id, "approve", attempt)).rejects.toThrow("Attempt unavailable");
      vi.advanceTimersByTime(1);
      await expect(actions.dispatch(id, "approve", attempt)).rejects.toThrow("dispatch failed");
      expect(approveManualRequest).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });
});
