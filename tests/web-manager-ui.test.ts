import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { javascript } from "../src/web-manager/assets.js";
import { patchSections } from "../src/write-requests/patch.js";

class Element {
  hidden = false;
  private ownText = "";
  get textContent(): string { return this.ownText + this.children.map(child => child.textContent).join(""); }
  set textContent(value: string) { this.ownText = value; this.children = []; }
  className = "";
  attributes = new Map<string, string>();
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  value = "";
  disabled = false;
  children: Element[] = [];
  listeners = new Map<string, (...args: any[]) => unknown>();
  addEventListener(name: string, handler: (...args: any[]) => unknown) { this.listeners.set(name, handler); }
  append(...children: Element[]) { this.children.push(...children); }
  replaceChildren(...children: Element[]) { this.children = children; }
  querySelectorAll(): Element[] { return this.children.flatMap(child => [...(child.isButton ? [child] : []), ...child.querySelectorAll()]); }
  isButton = false;
  scrollIntoView = vi.fn();
  focus = vi.fn();
  fire(name: string, ...args: any[]) { return this.listeners.get(name)?.(...args); }
}
const response = (body: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const fullPatch = (id: string, overrides: Record<string, unknown> = {}) => ({ kind: "patch", request_id: id, status: "pending", workspace_id: "ws", created_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-01T01:00:00Z", files: [{ path: "file", action: "update", additions: 1, deletions: 0 }], file_lines: [0], diff: "--- a/file\n+++ b/file\n@@ -0,0 +1 @@\n+test\n", ...overrides });

function setup(fetch: ReturnType<typeof vi.fn>, captureDocument?: (document: { hidden: boolean; fire(name: string): void }) => void, clock?: { setTimeout(fn: () => void, delay: number): number; clearTimeout(id: number): void }, confirm = () => true) {
  const elements = Object.fromEntries(["pair", "manager", "logout", "status", "list", "detail", "error", "pair-form", "code", "refresh", "unknown", "unknown-list", "retry", "inbox", "detail-page", "back", "kind-filter", "workspace-filter", "filter-empty", "filter-all", "filter-patch", "filter-command"].map(id => [id, new Element()]));
  elements["kind-filter"].value = "all";
  const listeners = new Map<string, () => void>();
  const document = { hidden: false, getElementById: (id: string) => elements[id], createElement: (tag: string) => { const element = new Element(); element.isButton = tag === "button"; return element; }, addEventListener: (name: string, handler: () => void) => listeners.set(name, handler), fire: (name: string) => { listeners.get(name)?.(); } };
  captureDocument?.(document);
  const windowListeners = new Map<string, () => void>();
  const window = { scrollY: 0, scrollTo: vi.fn(), addEventListener: (name: string, handler: () => void) => windowListeners.set(name, handler) };
  const history = { pushState: vi.fn(), back: () => windowListeners.get("popstate")?.() };
  vm.runInNewContext(javascript, { document, window, history, location: { pathname: "/" }, fetch, AbortController, setTimeout: clock?.setTimeout ?? vi.fn(() => 1), clearTimeout: clock?.clearTimeout ?? vi.fn(), crypto: { randomUUID: () => "test" }, confirm });
  return elements;
}

describe("web manager browser lifecycle", () => {
  it("filters requests with the segmented controls and keeps the selection after refresh", async () => {
    const patch = { kind: "patch", status: "pending", request_id: "wr_" + "a".repeat(24), workspace_id: "ws", created_at: "2026-01-01T00:00:00Z", expires_at: "2099-01-01T00:00:00Z", summary: { file_count: 0, files: [] } };
    const command = { kind: "command", status: "pending", request_id: "cr_" + "b".repeat(24), workspace_id: "ws", created_at: "2026-01-01T00:00:00Z", expires_at: "2099-01-01T00:00:00Z", summary: { executable: "pnpm", reason: "Run checks" } };
    const fetch = vi.fn((url: string) => Promise.resolve(url === "/session" ? response({ patch_actions: true }) : response({ schema_version: 1, state: "ok", total_pending: 2, overflow: false, requests: [patch, command] })));
    const elements = setup(fetch);
    await flush();
    elements["filter-command"].fire("click");
    expect(elements["filter-command"].attributes.get("aria-pressed")).toBe("true");
    expect(elements.list.children).toHaveLength(1);
    expect(elements.list.children[0].children).toHaveLength(1);
    expect(elements.list.children[0].textContent).toContain("pnpm");
    await elements.refresh.fire("click");
    expect(elements.list.children).toHaveLength(1);
    expect(elements.list.children[0].textContent).toContain("pnpm");
    elements["workspace-filter"].value = "other";
    elements["workspace-filter"].fire("change");
    expect(elements.list.children).toHaveLength(0);
    expect(elements["filter-empty"].hidden).toBe(false);
  });
  it("confirms an unreviewed inbox rejection without fetching the diff", async () => {
    const id = "wr_" + "a".repeat(24);
    const item = { kind: "patch", status: "pending", request_id: id, workspace_id: "ws", worktree_id: "tree", created_at: "2026-01-01T00:00:00Z", expires_at: "2099-01-01T00:00:00Z", summary: { file_count: 0, files: [] } };
    const fetch = vi.fn((url: string) => Promise.resolve(url === "/session" ? response({ patch_actions: true }) : url === "/inbox" ? response({ schema_version: 1, state: "ok", total_pending: 1, overflow: false, requests: [item] }) : response(fullPatch(id, { worktree_id: "tree", status: "rejected", resolved_at: "2026-01-01T00:30:00Z" }))));
    const confirm = vi.fn((_message: string) => true);
    const elements = setup(fetch, undefined, undefined, confirm);
    await flush();
    await elements.list.children[0].children[1].fire("click");
    expect(confirm.mock.calls[0][0]).toContain(id);
    expect(confirm.mock.calls[0][0]).toContain("ws / tree");
    expect(confirm.mock.calls[0][0]).toContain("diff has not been reviewed");
    expect(fetch.mock.calls.filter(([url]) => url === `/inbox/${id}`)).toHaveLength(0);
    expect(fetch.mock.calls.filter(([url]) => url === `/patch/${id}/reject`)).toHaveLength(1);
  });

  it("never dispatches a cancelled or expired inbox rejection", async () => {
    const id = "wr_" + "a".repeat(24);
    const item = { kind: "patch", status: "pending", request_id: id, workspace_id: "ws", created_at: "2026-01-01T00:00:00Z", expires_at: "2099-01-01T00:00:00Z", summary: { file_count: 0, files: [] } };
    const fetch = vi.fn((url: string) => Promise.resolve(url === "/session" ? response({ patch_actions: true }) : response({ schema_version: 1, state: "ok", total_pending: 1, overflow: false, requests: [item] })));
    const elements = setup(fetch, undefined, undefined, () => false);
    await flush();
    await elements.list.children[0].children[1].fire("click");
    item.expires_at = "2020-01-01T00:00:00Z";
    await elements.list.children[0].children[1].fire("click");
    expect(fetch.mock.calls.filter(([url]) => url.startsWith("/patch/"))).toHaveLength(0);
  });

  it("does not repeat an inbox rejection when its response is lost", async () => {
    const id = "wr_" + "a".repeat(24);
    const item = { kind: "patch", status: "pending", request_id: id, workspace_id: "ws", created_at: "2026-01-01T00:00:00Z", expires_at: "2099-01-01T00:00:00Z", summary: { file_count: 0, files: [] } };
    const fetch = vi.fn((url: string) => {
      if (url === "/session") return Promise.resolve(response({ patch_actions: true }));
      if (url === "/inbox") return Promise.resolve(response({ schema_version: 1, state: "ok", total_pending: 1, overflow: false, requests: [item] }));
      if (url.startsWith("/patch/")) return Promise.reject(new Error("lost response"));
      return Promise.resolve(response(fullPatch(id, { diff: undefined, file_lines: undefined })));
    });
    const elements = setup(fetch);
    await flush();
    const reject = elements.list.children[0].children[1];
    await reject.fire("click");
    await reject.fire("click");
    expect(elements.unknown.hidden).toBe(false);
    expect(fetch.mock.calls.filter(([url]) => url === `/patch/${id}/reject`)).toHaveLength(1);
    expect(fetch.mock.calls.filter(([url]) => url === `/inbox/${id}?receipt=true`)).toHaveLength(1);
  });
  it("returns from detail to the inbox using the back control", async () => {
    const id = "wr_" + "a".repeat(24);
    const item = { kind: "patch", status: "pending", request_id: id, workspace_id: "ws", created_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-01T01:00:00Z", summary: { file_count: 0, files: [] } };
    const fetch = vi.fn((url: string) => Promise.resolve(url === "/session" ? response({ patch_actions: false }) : url === "/inbox" ? response({ schema_version: 1, state: "ok", total_pending: 1, overflow: false, requests: [item] }) : response(fullPatch(id))));
    const elements = setup(fetch);
    await flush();
    await elements.list.children[0].children[0].fire("click");
    expect(elements.inbox.hidden).toBe(true);
    expect(elements["detail-page"].hidden).toBe(false);
    elements.back.fire("click");
    expect(elements.inbox.hidden).toBe(false);
    expect(elements["detail-page"].hidden).toBe(true);
    expect(elements.refresh.focus).toHaveBeenCalledOnce();
  });
  it("keeps a successful receipt visible after the pending list refreshes", async () => {
    const id = "wr_" + "a".repeat(24);
    const item = { kind: "patch", status: "pending", request_id: id, workspace_id: "ws", created_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-01T01:00:00Z", summary: { file_count: 0, files: [] } };
    let applied = false;
    const fetch = vi.fn((url: string) => {
      if (url === "/session") return Promise.resolve(response({ patch_actions: true }));
      if (url === "/inbox") return Promise.resolve(response({ schema_version: 1, state: "ok", total_pending: applied ? 0 : 1, overflow: false, requests: applied ? [] : [item] }));
      if (url.startsWith("/patch/")) { applied = true; return Promise.resolve(response(fullPatch(id, { status: "applied", resolved_at: "2026-01-01T00:30:00Z" }))); }
      return Promise.resolve(response(fullPatch(id)));
    });
    const elements = setup(fetch);
    await flush();
    await elements.list.children[0].children[0].fire("click");
    await elements.detail.querySelectorAll().find(button => button.textContent === "Approve")!.fire("click");
    await flush();
    expect(elements.list.children).toHaveLength(0);
    expect(elements.inbox.hidden).toBe(false);
    expect(elements.status.textContent).toContain("applied");
  });
  it("cancels the previous detail on selection and the current detail on logout", async () => {
    const signals: AbortSignal[] = [];
    const items = ["wr_" + "a".repeat(24), "wr_" + "b".repeat(24)].map(request_id => ({ kind: "patch", status: "pending", request_id, workspace_id: "ws", created_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-01T01:00:00Z", summary: { file_count: 0, files: [] } }));
    const fetch = vi.fn((url: string, options?: { signal?: AbortSignal }) => {
      if (url === "/session") return Promise.resolve(response({ patch_actions: false }));
      if (url === "/inbox") return Promise.resolve(response({ schema_version: 1, state: "ok", total_pending: 2, overflow: false, requests: items }));
      if (url === "/session/logout") return Promise.resolve(response(null, 204));
      signals.push(options!.signal!);
      return new Promise((_resolve, reject) => options!.signal!.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
    });
    const elements = setup(fetch);
    await flush();
    elements.list.children[0].children[0].fire("click");
    elements.list.children[1].children[0].fire("click");
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);
    await elements.logout.fire("click");
    expect(signals[1].aborted).toBe(true);
    expect(elements.manager.hidden).toBe(true);
  });

  it("coalesces refresh requests while an inbox read is active", async () => {
    let resolveInbox!: (value: unknown) => void;
    const first = new Promise(resolve => { resolveInbox = resolve; });
    let reads = 0;
    const fetch = vi.fn((url: string) => {
      if (url === "/session") return Promise.resolve(response({ patch_actions: false }));
      reads++;
      return reads === 1 ? first : Promise.resolve(response({ schema_version: 1, state: "ok", total_pending: 0, overflow: false, requests: [] }));
    });
    const elements = setup(fetch);
    await flush();
    elements.refresh.fire("click"); elements.refresh.fire("click");
    expect(reads).toBe(1);
    resolveInbox(response({ schema_version: 1, state: "ok", total_pending: 0, overflow: false, requests: [] }));
    await flush();
    expect(reads).toBe(2);
  });

  it("cancels the active poll when hidden and refreshes once when visible", async () => {
    let browserDocument!: { hidden: boolean; fire(name: string): void };
    const signals: AbortSignal[] = [];
    const fetch = vi.fn((url: string, options?: { signal?: AbortSignal }) => {
      if (url === "/session") return Promise.resolve(response({ patch_actions: false }));
      const signal = options!.signal!;
      signals.push(signal);
      return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
    });
    setup(fetch, document => { browserDocument = document; });
    await flush();
    expect(signals).toHaveLength(1);
    browserDocument.hidden = true; browserDocument.fire("visibilitychange");
    expect(signals[0].aborted).toBe(true);
    await flush();
    browserDocument.hidden = false; browserDocument.fire("visibilitychange");
    expect(signals).toHaveLength(2);
  });

  it("keeps actions disabled and reconciles the same ID on an invalid action receipt", async () => {
    const id = "wr_" + "a".repeat(24);
    const item = { kind: "patch", status: "pending", request_id: id, workspace_id: "ws", created_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-01T01:00:00Z", summary: { file_count: 0, files: [] } };
    const fetch = vi.fn((url: string) => {
      if (url === "/session") return Promise.resolve(response({ patch_actions: true }));
      if (url === "/inbox") return Promise.resolve(response({ schema_version: 1, state: "ok", total_pending: 1, overflow: false, requests: [item] }));
      if (url.startsWith("/patch/")) return Promise.resolve(response({ kind: "patch", request_id: id, status: "pending" }));
      return Promise.resolve(response(fullPatch(id)));
    });
    const elements = setup(fetch);
    await flush();
    await elements.list.children[0].children[0].fire("click");
    const buttons = elements.detail.querySelectorAll().filter(button => ["Approve", "Reject"].includes(button.textContent));
    expect(buttons).toHaveLength(2);
    await buttons[0].fire("click");
    expect(buttons.every(button => button.disabled)).toBe(true);
    expect(fetch.mock.calls.filter(([url]) => url === `/inbox/${id}?receipt=true`)).toHaveLength(1);
    expect(fetch.mock.calls.filter(([url]) => url.startsWith("/patch/"))).toHaveLength(1);
    expect(elements.unknown.hidden).toBe(false);
    expect(elements["unknown-list"].children[0].children[0].textContent).toContain(id);
  });

  it("clears request details and returns to pairing after session revocation", async () => {
    const id = "wr_" + "a".repeat(24);
    const item = { kind: "patch", status: "pending", request_id: id, workspace_id: "ws", created_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-01T01:00:00Z", summary: { file_count: 0, files: [] } };
    let revoked = false;
    const fetch = vi.fn((url: string) => {
      if (url === "/session") return Promise.resolve(response({ patch_actions: true }));
      if (url === "/inbox") return Promise.resolve(revoked ? response(null, 401) : response({ schema_version: 1, state: "ok", total_pending: 1, overflow: false, requests: [item] }));
      return Promise.resolve(response(fullPatch(id)));
    });
    const elements = setup(fetch);
    await flush();
    await elements.list.children[0].children[0].fire("click");
    expect(elements.detail.children.length).toBeGreaterThan(0);
    revoked = true;
    await elements.refresh.fire("click");
    expect(elements.pair.hidden).toBe(false);
    expect(elements.manager.hidden).toBe(true);
    expect(elements.detail.children).toHaveLength(0);
    expect(elements.list.children).toHaveLength(0);
  });

  it("clears stale details when the inbox becomes unavailable", async () => {
    const id = "wr_" + "a".repeat(24);
    const item = { kind: "patch", status: "pending", request_id: id, workspace_id: "ws", created_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-01T01:00:00Z", summary: { file_count: 0, files: [] } };
    let unavailable = false;
    const fetch = vi.fn((url: string) => {
      if (url === "/session") return Promise.resolve(response({ patch_actions: true }));
      if (url === "/inbox") return Promise.resolve(unavailable ? response(null, 503) : response({ schema_version: 1, state: "ok", total_pending: 1, overflow: false, requests: [item] }));
      return Promise.resolve(response(fullPatch(id)));
    });
    const elements = setup(fetch);
    await flush();
    await elements.list.children[0].children[0].fire("click");
    expect(elements.detail.querySelectorAll().find(button => button.textContent === "Approve")).toBeDefined();
    unavailable = true;
    await elements.refresh.fire("click");
    expect(elements.detail.children).toHaveLength(0);
    expect(elements.status.textContent).toContain("unavailable");
  });

  it("reconciles a selected request removed from a complete snapshot", async () => {
    const id = "wr_" + "a".repeat(24);
    const item = { kind: "patch", status: "pending", request_id: id, workspace_id: "ws", created_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-01T01:00:00Z", summary: { file_count: 0, files: [] } };
    let resolved = false, detailReads = 0;
    const fetch = vi.fn((url: string) => {
      if (url === "/session") return Promise.resolve(response({ patch_actions: true }));
      if (url === "/inbox") return Promise.resolve(response({ schema_version: 1, state: "ok", total_pending: resolved ? 0 : 1, overflow: false, requests: resolved ? [] : [item] }));
      detailReads++;
      return Promise.resolve(response(resolved ? fullPatch(id, { status: "expired", diff: undefined, file_lines: undefined }) : fullPatch(id)));
    });
    const elements = setup(fetch);
    await flush();
    await elements.list.children[0].children[0].fire("click");
    resolved = true;
    await elements.refresh.fire("click");
    await flush();
    expect(detailReads).toBe(3);
    expect(elements.detail.children.some(child => child.textContent.includes("expired"))).toBe(true);
    expect(elements.detail.querySelectorAll().some(button => button.textContent === "Approve")).toBe(false);
  });

  it("does not infer absence when the inbox overflows", async () => {
    const id = "wr_" + "a".repeat(24), date = "2026-01-01T00:00:00Z";
    const item = { kind: "patch", status: "pending", request_id: id, workspace_id: "ws", created_at: date, expires_at: date, summary: { file_count: 0, files: [] } };
    const overflow = Array.from({ length: 100 }, (_, i) => ({ kind: "command", status: "pending", request_id: "cr_" + i.toString(16).padStart(24, "0"), workspace_id: "ws", created_at: date, expires_at: date, summary: { executable: "true", reason: "test" } }));
    let full = false, resolved = false, detailReads = 0;
    const fetch = vi.fn((url: string) => {
      if (url === "/session") return Promise.resolve(response({ patch_actions: true }));
      if (url === "/inbox") return Promise.resolve(response({ schema_version: 1, state: "ok", total_pending: full ? 101 : 1, overflow: full, requests: full ? overflow : [item] }));
      detailReads++;
      return Promise.resolve(response(resolved ? fullPatch(id, { status: "expired", diff: undefined, file_lines: undefined }) : fullPatch(id)));
    });
    const elements = setup(fetch);
    await flush();
    await elements.list.children[0].children[0].fire("click");
    full = true;
    await elements.refresh.fire("click");
    await flush();
    expect(detailReads).toBe(2);
    expect(elements.detail.querySelectorAll().find(button => button.textContent === "Approve")?.disabled).toBe(false);
    resolved = true;
    await elements.refresh.fire("click");
    await flush();
    expect(detailReads).toBe(4);
    expect(elements.detail.children.some(child => child.textContent.includes("expired"))).toBe(true);
    expect(elements.detail.querySelectorAll().some(button => button.textContent === "Approve")).toBe(false);
  });

  it.each([
    { workspace_id: undefined },
    { expires_at: undefined },
    { diff: "not a unified diff", file_lines: [0] },
    { diff: "--- a/other\n+++ b/other\n@@ -1 +1 @@\n-old\n+new\n", file_lines: [0] },
    { diff: "--- a/file\n+++ b/file\n", file_lines: [0] },
    { diff: "--- a/file\n+++ b/file\n@@ -1,2 +1,2 @@\n-old\n+new\n", file_lines: [0] },
    { diff: "--- a/file\n+++ b/file\n@@ -999999999999999999999 +1 @@\n-old\n+new\n", file_lines: [0] },
    { diff: "unexpected prefix\n--- a/file\n+++ b/file\n@@ -0,0 +1 @@\n+test\n", file_lines: [1] },
  ])("never enables actions for an incomplete or mismatched patch detail %#", async (overrides) => {
    const id = "wr_" + "a".repeat(24);
    const item = { kind: "patch", status: "pending", request_id: id, workspace_id: "ws", created_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-01T01:00:00Z", summary: { file_count: 0, files: [] } };
    const fetch = vi.fn((url: string) => Promise.resolve(url === "/session" ? response({ patch_actions: true }) : url === "/inbox" ?
      response({ schema_version: 1, state: "ok", total_pending: 1, overflow: false, requests: [item] }) : response(fullPatch(id, overrides))));
    const elements = setup(fetch);
    await flush();
    await elements.list.children[0].children[0].fire("click");
    expect(elements.detail.querySelectorAll().some(button => button.textContent === "Approve")).toBe(false);
  });

  it.each([
    { diff: "--- /dev/null\n+++ b/file\n", file: { path: "file", action: "create", additions: 0, deletions: 0 } },
    { diff: "--- a/file\r\n+++ b/file\r\n@@ -1 +1 @@\r\n-old\r\n+new\r\n", file: { path: "file", action: "update", additions: 1, deletions: 1 } },
    { diff: "--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n", file: { path: "file", action: "update", additions: 1, deletions: 1 } },
    { diff: "--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new\n@@ -4 +4 @@\n-one\n+two\n", file: { path: "file", action: "update", additions: 2, deletions: 2 } },
  ])("allows a complete canonical patch variant %#", async ({ diff, file }) => {
    const id = "wr_" + "a".repeat(24);
    const item = { kind: "patch", status: "pending", request_id: id, workspace_id: "ws", created_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-01T01:00:00Z", summary: { file_count: 1, files: [file] } };
    const positions = patchSections(diff).map(section => section.line);
    const fetch = vi.fn((url: string) => Promise.resolve(url === "/session" ? response({ patch_actions: true }) : url === "/inbox" ?
      response({ schema_version: 1, state: "ok", total_pending: 1, overflow: false, requests: [item] }) : response(fullPatch(id, { files: [file], file_lines: positions, diff }))));
    const elements = setup(fetch);
    await flush();
    await elements.list.children[0].children[0].fire("click");
    expect(elements.detail.querySelectorAll().some(button => button.textContent === "Approve" && !button.disabled)).toBe(true);
  });

  it("distinguishes a stopped service from an unpaired session", async () => {
    const elements = setup(vi.fn(() => Promise.reject(new Error("network"))));
    await flush();
    expect(elements.pair.hidden).toBe(true);
    expect(elements.error.textContent).toBe("Service unavailable.");
    expect(elements.retry.hidden).toBe(false);
  });

  it("fails closed when a snapshot claims an incorrect overflow state", async () => {
    const fetch = vi.fn((url: string) => Promise.resolve(url === "/session" ? response({ patch_actions: false }) :
      response({ schema_version: 1, state: "ok", total_pending: 0, overflow: true, requests: [] })));
    const elements = setup(fetch);
    await flush();
    expect(elements.status.textContent).toContain("unavailable");
    expect(elements.list.children).toHaveLength(0);
  });

  it("renders bidi controls visibly while preserving patch line breaks", async () => {
    const id = "wr_" + "a".repeat(24);
    const item = { kind: "patch", status: "pending", request_id: id, workspace_id: "ws\u202eevil", created_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-01T01:00:00Z", summary: { file_count: 0, files: [] } };
    const fetch = vi.fn((url: string) => Promise.resolve(url === "/session" ? response({ patch_actions: false }) : url === "/inbox" ?
      response({ schema_version: 1, state: "ok", total_pending: 1, overflow: false, requests: [item] }) :
      response(fullPatch(id, { workspace_id: "ws\u202eevil", files: [{ path: "file", action: "update", additions: 1, deletions: 1 }], diff: "--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new\u202evalue" }))));
    const elements = setup(fetch);
    await flush();
    expect(elements.list.children[0].children[0].textContent).toContain("\\u{202e}");
    await elements.list.children[0].children[0].fire("click");
    expect(elements.detail.children.some(child => child.textContent.includes("-old\n+new\\u{202e}value"))).toBe(true);
  });

  it("keeps an unresolved ID accessible after it disappears from pending", async () => {
    const id = "wr_" + "a".repeat(24);
    const item = { kind: "patch", status: "pending", request_id: id, workspace_id: "ws", created_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-01T01:00:00Z", summary: { file_count: 0, files: [] } };
    let dispatched = false, receiptReads = 0;
    const fetch = vi.fn((url: string) => {
      if (url === "/session") return Promise.resolve(response({ patch_actions: true }));
      if (url === "/inbox") return Promise.resolve(response({ schema_version: 1, state: "ok", total_pending: dispatched ? 0 : 1, overflow: false, requests: dispatched ? [] : [item] }));
      if (url.startsWith("/patch/")) { dispatched = true; return Promise.reject(new Error("lost response")); }
      if (url.includes("?receipt=true")) return Promise.resolve(response(++receiptReads === 1 ? { kind: "patch", request_id: id, status: "applied" } : fullPatch(id, { workspace_id: "other", status: "applied", resolved_at: "2026-01-01T00:30:00Z", diff: undefined, file_lines: undefined })));
      return Promise.resolve(response(fullPatch(id)));
    });
    const elements = setup(fetch);
    await flush();
    await elements.list.children[0].children[0].fire("click");
    await elements.detail.querySelectorAll().find(button => button.textContent === "Approve")!.fire("click");
    await flush();
    expect(elements.list.children).toHaveLength(0);
    expect(elements.unknown.hidden).toBe(false);
    await elements["unknown-list"].children[0].children[0].fire("click");
    expect(elements.detail.children[0].textContent).toContain(id);
    expect(elements.unknown.hidden).toBe(false);
    expect(fetch.mock.calls.filter(([url]) => url === `/inbox/${id}?receipt=true`)).toHaveLength(2);
  });

  it("clears uncertainty after the same-ID receipt confirms a terminal result", async () => {
    const id = "wr_" + "a".repeat(24);
    const item = { kind: "patch", status: "pending", request_id: id, workspace_id: "ws", created_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-01T01:00:00Z", summary: { file_count: 0, files: [] } };
    const fetch = vi.fn((url: string) => {
      if (url === "/session") return Promise.resolve(response({ patch_actions: true }));
      if (url === "/inbox") return Promise.resolve(response({ schema_version: 1, state: "ok", total_pending: 0, overflow: false, requests: [] }));
      if (url.startsWith("/patch/")) return Promise.reject(new Error("lost response"));
      if (url.includes("?receipt=true")) return Promise.resolve(response(fullPatch(id, { status: "applied", resolved_at: "2026-01-01T00:30:00Z", diff: undefined, file_lines: undefined })));
      return Promise.resolve(response(fullPatch(id)));
    });
    let first = true;
    const fetchWithInitialInbox = vi.fn((url: string) => {
      if (url === "/inbox" && first) { first = false; return Promise.resolve(response({ schema_version: 1, state: "ok", total_pending: 1, overflow: false, requests: [item] })); }
      return fetch(url);
    });
    const elements = setup(fetchWithInitialInbox);
    await flush();
    await elements.list.children[0].children[0].fire("click");
    await elements.detail.querySelectorAll().find(button => button.textContent === "Approve")!.fire("click");
    expect(elements.unknown.hidden).toBe(true);
    expect(elements.detail.children.some(child => child.textContent === "Observed: applied")).toBe(true);
    expect(fetch.mock.calls.filter(([url]) => url.startsWith("/patch/"))).toHaveLength(1);
  });

  it("navigates to the selected file while preserving the complete diff", async () => {
    const id = "wr_" + "a".repeat(24);
    const item = { kind: "patch", status: "pending", request_id: id, workspace_id: "ws", created_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-01T01:00:00Z", summary: { file_count: 0, files: [] } };
    const diff = "--- first\n+++ first\n@@ -0,0 +1 @@\n+one\n--- second\n+++ second\n@@ -0,0 +1 @@\n+two\n";
    const fetch = vi.fn((url: string) => Promise.resolve(url === "/session" ? response({ patch_actions: false }) : url === "/inbox" ?
      response({ schema_version: 1, state: "ok", total_pending: 1, overflow: false, requests: [item] }) :
      response(fullPatch(id, { files: [{ path: "first", action: "update", additions: 1, deletions: 0 }, { path: "second", action: "update", additions: 1, deletions: 0 }], file_lines: [0, 4], diff }))));
    const elements = setup(fetch);
    await flush();
    await elements.list.children[0].children[0].fire("click");
    const buttons = elements.detail.querySelectorAll();
    const secondSegment = elements.detail.children.find(child => child.textContent.startsWith("--- second"))!;
    buttons.find(button => button.textContent.startsWith("second"))!.fire("click");
    expect(secondSegment.scrollIntoView).toHaveBeenCalledOnce();
    const firstSegment = elements.detail.children.find(child => child.textContent.startsWith("--- first"))!;
    expect(firstSegment.textContent + secondSegment.textContent).toBe(diff);
  });

  it("does not let an old session's late action clear a new session's unknown outcome", async () => {
    const id = "wr_" + "a".repeat(24);
    const item = { kind: "patch", status: "pending", request_id: id, workspace_id: "ws", created_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-01T01:00:00Z", summary: { file_count: 0, files: [] } };
    let resolveOld!: (value: unknown) => void;
    const oldAction = new Promise(resolve => { resolveOld = resolve; });
    let actions = 0;
    const fetch = vi.fn((url: string) => {
      if (url === "/session") return Promise.resolve(response({ patch_actions: true }));
      if (url === "/session/logout" || url === "/session/pair") return Promise.resolve(response(null, 204));
      if (url === "/inbox") return Promise.resolve(response({ schema_version: 1, state: "ok", total_pending: 1, overflow: false, requests: [item] }));
      if (url.startsWith("/patch/")) return ++actions === 1 ? oldAction : new Promise(() => {});
      return Promise.resolve(response(fullPatch(id)));
    });
    const elements = setup(fetch);
    await flush();
    await elements.list.children[0].children[0].fire("click");
    const old = elements.detail.querySelectorAll().find(button => button.textContent === "Approve")!.fire("click");
    await elements.logout.fire("click");
    await elements["pair-form"].fire("submit", { preventDefault() {} });
    await flush();
    await elements.list.children[0].children[0].fire("click");
    const current = elements.detail.querySelectorAll().find(button => button.textContent === "Approve")!;
    current.fire("click");
    expect(elements.unknown.hidden).toBe(false);
    resolveOld(response({ kind: "patch", request_id: id, status: "applied" }));
    await old;
    expect(elements.unknown.hidden).toBe(false);
    expect(elements["unknown-list"].children[0].children[0].textContent).toContain(id);
    expect(current.disabled).toBe(true);
  });

  it("times out a stalled poll and reports it as unavailable", async () => {
    let deadline!: () => void;
    const clock = { setTimeout: (fn: () => void, delay: number) => { if (delay === 8000) deadline = fn; return 1; }, clearTimeout: () => {} };
    const fetch = vi.fn((url: string, options?: { signal?: AbortSignal }) => {
      if (url === "/session") return Promise.resolve(response({ patch_actions: false }));
      return new Promise((_resolve, reject) => options!.signal!.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
    });
    const elements = setup(fetch, undefined, clock);
    await flush();
    deadline();
    await flush();
    expect(elements.status.textContent).toContain("Request timed out");
    expect(elements.list.children).toHaveLength(0);
  });

  it("reconciles the same ID after an action timeout without another POST", async () => {
    const id = "wr_" + "a".repeat(24);
    const item = { kind: "patch", status: "pending", request_id: id, workspace_id: "ws", created_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-01T01:00:00Z", summary: { file_count: 0, files: [] } };
    let deadline!: () => void;
    const clock = { setTimeout: (fn: () => void, delay: number) => { if (delay === 8000) deadline = fn; return 1; }, clearTimeout: () => {} };
    const fetch = vi.fn((url: string, options?: { signal?: AbortSignal }) => {
      if (url === "/session") return Promise.resolve(response({ patch_actions: true }));
      if (url === "/inbox") return Promise.resolve(response({ schema_version: 1, state: "ok", total_pending: 1, overflow: false, requests: [item] }));
      if (url.startsWith("/patch/")) return new Promise((_resolve, reject) => options!.signal!.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
      if (url.includes("?receipt=true")) return Promise.resolve(response(fullPatch(id, { diff: undefined, file_lines: undefined })));
      return Promise.resolve(response(fullPatch(id)));
    });
    const elements = setup(fetch, undefined, clock);
    await flush();
    await elements.list.children[0].children[0].fire("click");
    const action = elements.detail.querySelectorAll().find(button => button.textContent === "Approve")!.fire("click");
    deadline();
    await action;
    expect(elements.unknown.hidden).toBe(false);
    expect(fetch.mock.calls.filter(([url]) => url.startsWith("/patch/"))).toHaveLength(1);
    expect(fetch.mock.calls.filter(([url]) => url === `/inbox/${id}?receipt=true`)).toHaveLength(1);
  });

  it("keeps selected actions disabled if the same-ID check times out", async () => {
    const id = "wr_" + "a".repeat(24);
    const item = { kind: "patch", status: "pending", request_id: id, workspace_id: "ws", created_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-01T01:00:00Z", summary: { file_count: 0, files: [] } };
    let deadline!: () => void, absent = false, stall = true;
    const clock = { setTimeout: (fn: () => void, delay: number) => { if (delay === 8000) deadline = fn; return 1; }, clearTimeout: () => {} };
    const fetch = vi.fn((url: string, options?: { signal?: AbortSignal }) => {
      if (url === "/session") return Promise.resolve(response({ patch_actions: true }));
      if (url === "/inbox") return Promise.resolve(response({ schema_version: 1, state: "ok", total_pending: absent ? 0 : 1, overflow: false, requests: absent ? [] : [item] }));
      if (url.includes("?receipt=true")) return stall ? new Promise((_resolve, reject) => options!.signal!.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))) : Promise.resolve(response(fullPatch(id, { diff: undefined, file_lines: undefined })));
      return Promise.resolve(response(fullPatch(id)));
    });
    const elements = setup(fetch, undefined, clock);
    await flush();
    await elements.list.children[0].children[0].fire("click");
    const approve = elements.detail.querySelectorAll().find(button => button.textContent === "Approve")!;
    absent = true;
    await elements.refresh.fire("click");
    expect(approve.disabled).toBe(true);
    deadline();
    await flush();
    expect(approve.disabled).toBe(true);
    expect(elements.status.textContent).toContain("unavailable");
    stall = false;
    await elements.refresh.fire("click");
    await flush();
    expect(approve.disabled).toBe(false);
  });
});
