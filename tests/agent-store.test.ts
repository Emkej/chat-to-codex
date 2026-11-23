import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AgentRequestStore, type AgentRecord } from "../src/agent-requests/store.js";
import { makeTmpDir } from "./helpers.js";

function record(): AgentRecord {
  return { id: `ar_${"a".repeat(24)}`, kind: "agent", status: "pending", workspaceId: "ws", targetRoot: "/synthetic", prompt: "synthetic", model: "model", effort: "low", createdAt: "2026-11-23T00:00:00Z", expiresAt: "2026-11-23T01:00:00Z" };
}

describe("agent request store", () => {
  it("persists private records and updates a claimed request", () => {
    const store = new AgentRequestStore(makeTmpDir("agent-store"));
    const initial = record();
    store.create(initial);
    expect(fs.statSync(store.directory).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(store.directory, `${initial.id}.json`)).mode & 0o777).toBe(0o600);
    store.update({ ...initial, status: "starting" });
    expect(new AgentRequestStore(path.dirname(store.directory)).get(initial.id)?.status).toBe("starting");
    expect(() => store.update({ ...initial, status: "starting", prompt: "changed" })).toThrow();
    expect(store.get(initial.id)?.prompt).toBe("synthetic");
    expect(() => store.create(initial)).toThrow();
  });

  it("rejects invalid IDs, oversized prompts, and corrupt persisted records", () => {
    const store = new AgentRequestStore(makeTmpDir("agent-store"));
    expect(() => store.get("../outside")).toThrow();
    expect(() => store.create({ ...record(), prompt: "x".repeat(65537) })).toThrow();
    const initial = record();
    store.create(initial);
    fs.writeFileSync(path.join(store.directory, `${initial.id}.json`), "{}");
    expect(() => store.get(initial.id)).toThrow();
  });

  it("does not follow a record symlink", () => {
    const root = makeTmpDir("agent-store"), store = new AgentRequestStore(root), initial = record();
    const outside = path.join(root, "outside");
    fs.writeFileSync(outside, JSON.stringify(initial));
    fs.symlinkSync(outside, path.join(store.directory, `${initial.id}.json`));
    expect(() => store.get(initial.id)).toThrow();
  });

  it("serves repeated catalog reads from the broker-owned snapshot", () => {
    const store = new AgentRequestStore(makeTmpDir('agent-catalog'));
    const initial = record(); store.create(initial);
    const get = vi.spyOn(store, 'get');
    expect(store.list().map(item => item.id)).toEqual([initial.id]);
    expect(store.list()[0]).not.toHaveProperty('prompt');
    expect(store.list()[0]).not.toHaveProperty('summary');
    expect(store.list().map(item => item.id)).toEqual([initial.id]);
    expect(get).not.toHaveBeenCalled();
    store.update({ ...initial, status: 'starting' });
    expect(store.list()[0]?.status).toBe('starting');
    store.remove(initial.id);
    expect(store.list()).toEqual([]);
  });
});
