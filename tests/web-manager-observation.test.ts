import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { startBroker } from "../src/broker/server.js";
import { WebObservation } from "../src/web-manager/observation.js";
import { WriteRequestStore } from "../src/write-requests/store.js";
import { CommandRequestStore } from "../src/command-requests/store.js";
import { patchInboxItem } from "../src/inbox/contract.js";
import { patchSections } from "../src/write-requests/patch.js";
import type { WriteRequestService } from "../src/write-requests/service.js";
import type { CommandRequestService } from "../src/command-requests/service.js";

describe("web inbox observation", () => {
  it("locates real file headers without confusing hunk text for headers", () => {
    const diff = "--- a/first\n+++ b/first\n@@ -1 +1 @@\n--- a/decoy\n+++ b/decoy\n--- a/second\n+++ b/second\n@@ -1 +1 @@\n-old\n+new\n";
    expect(patchSections(diff).map(section => section.line)).toEqual([0, 5]);
    expect(patchSections(diff.replace(/\n/g, "\r\n")).map(section => section.line)).toEqual([0, 5]);
    const large = "--- /dev/null\n+++ b/large.txt\n@@ -0,0 +1 @@\n+" + "x".repeat(1024 * 1024 - 128) + "\n";
    expect(patchSections(large)).toMatchObject([{ path: "large.txt", line: 0, additions: 1, deletions: 0 }]);
  });
  it("adds per-file totals only when requested, preserving the CLI summary", () => {
    const record = { id: "wr_" + "a".repeat(24), kind: "patch" as const, status: "pending" as const, workspaceId: "ws", approvalMode: "manual-local" as const,
      files: [{ path: "src/example.ts", operation: "update" as const, additions: 3, deletions: 2, resultSha256: "a".repeat(64) }], preconditions: [],
      createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() };
    expect(patchInboxItem(record).summary).toEqual({ file_count: 1 });
    expect(patchInboxItem(record, true).summary).toEqual({ file_count: 1, files: [{ path: "src/example.ts", additions: 3, deletions: 2 }] });
  });
  it("cancels the other scan when either inbox source fails", async () => {
    let scanSignal!: AbortSignal;
    const writes = { observeInbox: async () => { throw new Error("source failed"); } } as unknown as WriteRequestService;
    const commands = { observeInbox: ({ signal }: { signal: AbortSignal }) => {
      scanSignal = signal;
      return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("cancelled"))));
    } } as unknown as CommandRequestService;
    const observer = new WebObservation(writes, commands);
    await expect(observer.inbox(new AbortController().signal)).rejects.toThrow("source failed");
    expect(scanSignal.aborted).toBe(true);
  });
  it("merges bounded broker observations and returns exact detail without mutation", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-web-observe-"));
    const broker = await startBroker({ stateDir, port: 0, persistRuntime: false });
    try {
      const writes = (broker.writeRequests as any).store as WriteRequestStore;
      const commands = (broker.commandRequests as any).options.store as CommandRequestStore;
      const createdAt = new Date().toISOString(), expiresAt = new Date(Date.now() + 60_000).toISOString();
      const patchId = "wr_" + "a".repeat(24), commandId = "cr_" + "b".repeat(24);
      const patch = "--- /dev/null\n+++ b/file.txt\n@@ -0,0 +1 @@\n+<script>unsafe</script>\n";
      writes.create({ id: patchId, kind: "patch", status: "pending", workspaceId: "ws", worktreeId: "wt", approvalMode: "manual-local", files: [{ path: "file.txt", operation: "create", additions: 1, deletions: 0, resultSha256: "a".repeat(64) }], preconditions: [], patch, createdAt, expiresAt });
      commands.create({ id: commandId, kind: "command", status: "pending", workspaceId: "ws", argv: ["echo", "one arg"], cwd: ".", reason: "test", createdAt, expiresAt });
      const observer = new WebObservation(broker.writeRequests!, broker.commandRequests!);
      const signal = new AbortController().signal;
      expect(await observer.inbox(signal)).toMatchObject({ total_pending: 2, overflow: false });
      const summary = (await observer.inbox(signal)).requests.find(item => item.request_id === patchId);
      expect(summary?.summary).toEqual({ file_count: 1, files: [{ path: "file.txt", additions: 1, deletions: 0 }] });
      expect(await observer.detail(patchId, signal)).toMatchObject({ worktree_id: "wt", diff: patch, file_lines: [0] });
      expect(await observer.detail(patchId, signal, true)).not.toHaveProperty("diff");
      const mismatchedId = "wr_" + "d".repeat(24);
      writes.create({ id: mismatchedId, kind: "patch", status: "pending", workspaceId: "ws", approvalMode: "manual-local", files: [{ path: "different.txt", operation: "create", additions: 1, deletions: 0, resultSha256: "a".repeat(64) }], preconditions: [], patch, createdAt, expiresAt });
      await expect(observer.detail(mismatchedId, signal)).rejects.toThrow("Incomplete patch metadata");
      writes.remove(mismatchedId);
      writes.create({ id: mismatchedId, kind: "patch", status: "pending", workspaceId: "ws", approvalMode: "manual-local", files: [{ path: "file.txt", operation: "create", additions: 99, deletions: 0, resultSha256: "a".repeat(64) }], preconditions: [], patch, createdAt, expiresAt });
      await expect(observer.detail(mismatchedId, signal)).rejects.toThrow("Incomplete patch metadata");
      writes.remove(mismatchedId);
      expect(await observer.detail(commandId, signal)).toMatchObject({ argv: ["echo", "one arg"], cwd: "." });
      expect(commands.get(commandId)!.status).toBe("pending");
      await broker.commandRequests!.reject(commandId);
      expect(await observer.detail(commandId, signal)).toMatchObject({ status: "rejected" });
      for (let i = 0; i < 101; i++) {
        commands.create({ id: "cr_" + i.toString(16).padStart(24, "0"), kind: "command", status: "pending", workspaceId: "ws", argv: ["echo"], cwd: ".", reason: "test", createdAt, expiresAt });
      }
      const overflow = await observer.inbox(signal);
      expect(overflow.total_pending).toBe(102);
      expect(overflow.requests).toHaveLength(100);
      expect(overflow.overflow).toBe(true);
      (broker.commandRequests as any).catalog = undefined; // Exercise corruption detection on the fallback path.
      fs.writeFileSync(path.join(commands.directory, "cr_" + "c".repeat(24) + ".json"), "{}");
      await expect(observer.inbox(signal)).rejects.toThrow();
      const cancelled = new AbortController(); cancelled.abort();
      await expect(observer.inbox(cancelled.signal)).rejects.toThrow();
    } finally { await broker.close(); fs.rmSync(stateDir, { recursive: true, force: true }); }
  });
});
