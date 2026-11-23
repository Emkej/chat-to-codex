import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startBroker, type Broker } from "../src/broker/server.js";
import { VERSION } from "../src/version.js";
import { Workspace } from "../src/workspace/manager.js";
import { appendExecutionRecord } from "../src/execution/records.js";
import { makeTmpDir, cleanup, write, git, makeGitRepo, isolateStateDir } from "./helpers.js";

let stateDir: string;
let flowRoot: string;
let linkeeRoot: string;
let broker: Broker;
let client: Client;
let flowId: string;
let linkeeId: string;

function textOf(result: { content?: unknown }): string {
  const content = result.content as { type: string; text: string }[];
  return content?.[0]?.text ?? "";
}

function jsonOf<T = Record<string, unknown>>(result: { content?: unknown }): T {
  return JSON.parse(textOf(result)) as T;
}

async function callRaw(name: string, args: Record<string, unknown>) {
  return client.callTool({ name, arguments: args });
}

async function call<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
  const result = await callRaw(name, args);
  return jsonOf<T>(result);
}

beforeAll(async () => {
  stateDir = makeTmpDir("broker-state");
  isolateStateDir(); // keep anything state-dir-touching away from the real profile

  flowRoot = makeTmpDir("flow");
  makeGitRepo(flowRoot);
  write(flowRoot, "FLOW_MARKER.txt", "this is the flow project\n");
  git(flowRoot, "add", "FLOW_MARKER.txt");
  git(flowRoot, "commit", "-m", "add flow marker");
  git(flowRoot, "checkout", "-b", "repo-snapshot");
  write(flowRoot, "BRANCH_MARKER.txt", "this is an unchecked-out branch\n");
  git(flowRoot, "add", "BRANCH_MARKER.txt");
  git(flowRoot, "commit", "-m", "add repository snapshot marker");
  git(flowRoot, "checkout", "main");
  write(flowRoot, ".env", "FLOW_SECRET=1\n");

  linkeeRoot = makeTmpDir("linkee");
  makeGitRepo(linkeeRoot);
  write(linkeeRoot, "LINKEE_MARKER.txt", "this is the linkee project\n");

  broker = await startBroker({
    stateDir,
    port: 0,
    persistRuntime: false,
    authStoreFile: path.join(makeTmpDir("broker-auth"), "store.json"),
  });
  flowId = broker.registry.register({ root: flowRoot, displayName: "Flow" }).id;
  linkeeId = broker.registry.register({ root: linkeeRoot, displayName: "Linkee" }).id;

  const tokens = broker.authStore.issueTokens({
    clientId: "broker-it-client",
    scopes: ["workspace.read", "workspace.search", "git.read", "execution.read", "offline_access"],
  });

  client = new Client({ name: "c2c-broker-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${broker.localBaseUrl()}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${tokens.accessToken}` } },
  });
  await client.connect(transport);
});

afterAll(async () => {
  await client.close();
  await broker.close();
  cleanup(stateDir);
  cleanup(flowRoot);
  cleanup(linkeeRoot);
});

describe("broker tool surface", () => {
  it("exposes the broker proposal and read-only receipt tools with truthful annotations", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name).sort();
    expect(names).toEqual([
      "agent_models",
      "execution_summary",
      "get_agent_task",
      "get_command_request",
      "get_write_request",
      "git_browse",
      "git_compare",
      "git_diff",
      "git_history",
      "git_search",
      "git_status",
      "interrupt_agent_task",
      "list_branches",
      "list_directory",
      "list_workspaces",
      "list_worktrees",
      "list_write_requests",
      "propose_agent_task",
      "propose_patch",
      "propose_text_edits",
      "read_file",
      "read_files",
      "request_command",
      "search_workspace",
      "test_status",
      "workspace_info",
    ]);
    for (const tool of tools.filter((item) => !["propose_patch", "propose_text_edits", "request_command", "propose_agent_task", "interrupt_agent_task"].includes(item.name))) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
    }
    expect(tools.find((tool) => tool.name === "propose_patch")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    });
    expect(tools.find((tool) => tool.name === "propose_text_edits")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    });
    for (const forbidden of [
      "apply_patch",
      "write_file",
      "delete_file",
      "execute_shell",
      "git_commit",
      "set_workspace",
      "register_workspace",
    ]) {
      expect(names).not.toContain(forbidden);
    }
  });

  it("requires git.read for list_worktrees", async () => {
    const token = broker.authStore.issueTokens({ clientId: "broker-it-worktree-scope", scopes: ["workspace.read"] });
    const limitedClient = new Client({ name: "c2c-broker-scope-test", version: "1.0.0" });
    await limitedClient.connect(
      new StreamableHTTPClientTransport(new URL(`${broker.localBaseUrl()}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token.accessToken}` } },
      })
    );
    try {
      const result = await limitedClient.callTool({ name: "list_worktrees", arguments: { workspace: flowId } });
      expect(result.isError).toBe(true);
      expect(jsonOf(result).error).toBe("INSUFFICIENT_SCOPE");
    } finally {
      await limitedClient.close();
    }
  });

  it("requires the repository scope and reads committed branch snapshots with it", async () => {
    const denied = await callRaw("list_branches", { workspace: flowId });
    expect(denied.isError).toBe(true);
    expect(jsonOf(denied).error).toBe("INSUFFICIENT_SCOPE");

    const token = broker.authStore.issueTokens({
      clientId: "broker-it-repository-scope",
      scopes: ["git.repository.read"],
    });
    const repositoryClient = new Client({ name: "c2c-broker-repository-test", version: "1.0.0" });
    await repositoryClient.connect(
      new StreamableHTTPClientTransport(new URL(`${broker.localBaseUrl()}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token.accessToken}` } },
      })
    );
    try {
      const branches = jsonOf<{ branches: { ref: string }[] }>(
        await repositoryClient.callTool({ name: "list_branches", arguments: { workspace: flowId } })
      );
      expect(branches.branches.some((branch) => branch.ref === "refs/heads/repo-snapshot")).toBe(true);

      const browseResult = await repositoryClient.callTool({
        name: "git_browse",
        arguments: { workspace: flowId, ref: "refs/heads/repo-snapshot", path: "BRANCH_MARKER.txt" },
      });
      const browsed = jsonOf<{ kind: string; content: string }>(browseResult);
      expect(browsed).toMatchObject({ kind: "file", content: "this is an unchecked-out branch" });
      expect(browseResult.structuredContent).toEqual({ data: browsed });

      const searched = jsonOf<{ matches: { path: string; line: number; text: string }[] }>(
        await repositoryClient.callTool({
          name: "git_search",
          arguments: { workspace: flowId, ref: "refs/heads/repo-snapshot", query: "unchecked-out" },
        })
      );
      expect(searched.matches).toEqual([{ path: "BRANCH_MARKER.txt", line: 1, text: "this is an unchecked-out branch" }]);

      const compared = jsonOf<{ diff: string; comparison: string }>(
        await repositoryClient.callTool({
          name: "git_compare",
          arguments: {
            workspace: flowId,
            base_ref: "refs/heads/main",
            target_ref: "refs/heads/repo-snapshot",
          },
        })
      );
      expect(compared.comparison).toBe("merge_base_to_target");
      expect(compared.diff).toContain("BRANCH_MARKER.txt");

      const summary = jsonOf<{
        view: string;
        summary: { change_type: string; path: string; additions: number | null; deletions: number | null }[];
        summary_count: number;
        has_more: boolean;
        next_summary_offset: number | null;
      }>(
        await repositoryClient.callTool({
          name: "git_compare",
          arguments: {
            workspace: flowId,
            base_ref: "refs/heads/main",
            target_ref: "refs/heads/repo-snapshot",
            view: "summary",
          },
        })
      );
      expect(summary.view).toBe("summary");
      expect(summary.summary).toContainEqual({
        change_type: "add",
        path: "BRANCH_MARKER.txt",
        old_path: null,
        new_path: "BRANCH_MARKER.txt",
        additions: 1,
        deletions: 0,
      });
      expect(summary.summary_count).toBe(1);
      expect(summary.has_more).toBe(false);
      expect(summary.next_summary_offset).toBeNull();

      const history = jsonOf<{
        ref: string;
        commit: string;
        entries: { commit: string; author: string; subject: string; paths: { path: string; change_type: string }[] }[];
        has_more: boolean;
        next_offset: number | null;
      }>(await repositoryClient.callTool({
        name: "git_history",
        arguments: {
          workspace: flowId,
          ref: "refs/heads/repo-snapshot",
          limit: 1,
        },
      }));
      expect(history.ref).toBe("refs/heads/repo-snapshot");
      expect(history.entries[0]).toMatchObject({
        subject: "add repository snapshot marker",
        paths: [{ path: "BRANCH_MARKER.txt", change_type: "add" }],
      });
      expect(history.entries[0].author).not.toContain("@");
      expect(history.has_more).toBe(true);
      expect(history.next_offset).toBe(1);

      const historyContinuation = await repositoryClient.callTool({
        name: "git_history",
        arguments: {
          workspace: flowId,
          ref: "refs/heads/repo-snapshot",
          limit: 1,
          offset: 1,
          expected_commit: history.commit,
        },
      });
      expect(jsonOf<{ offset: number }>(historyContinuation).offset).toBe(1);

      const invalidSummaryPage = await repositoryClient.callTool({
        name: "git_compare",
        arguments: {
          workspace: flowId,
          base_ref: "refs/heads/main",
          target_ref: "refs/heads/repo-snapshot",
          view: "summary",
          offset: 1,
        },
      });
      expect(invalidSummaryPage.isError).toBe(true);
      expect(jsonOf(invalidSummaryPage).error).toBe("INVALID_ARGUMENT");
    } finally {
      await repositoryClient.close();
    }
  });

  it("rejects repository inspection for a linked-worktree-only registration", async () => {
    const parent = makeTmpDir("broker-linked-repository");
    const mainRoot = path.join(parent, "main");
    const linkedRoot = path.join(parent, "linked");
    fs.mkdirSync(mainRoot, { recursive: true });
    makeGitRepo(mainRoot);
    git(mainRoot, "worktree", "add", "-b", "linked-only", linkedRoot);
    const linkedId = broker.registry.register({ root: linkedRoot, displayName: "Linked only" }).id;
    const token = broker.authStore.issueTokens({
      clientId: "broker-it-linked-repository-scope",
      scopes: ["git.repository.read"],
    });
    const linkedClient = new Client({ name: "c2c-broker-linked-repository-test", version: "1.0.0" });
    await linkedClient.connect(
      new StreamableHTTPClientTransport(new URL(`${broker.localBaseUrl()}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token.accessToken}` } },
      })
    );
    try {
      const result = await linkedClient.callTool({ name: "list_branches", arguments: { workspace: linkedId } });
      expect(result.isError).toBe(true);
      expect(jsonOf(result).error).toBe("REPOSITORY_SCOPE_UNAVAILABLE");
    } finally {
      await linkedClient.close();
      broker.registry.remove(linkedId);
      git(mainRoot, "worktree", "remove", "--force", linkedRoot);
      cleanup(parent);
    }
  });

  it("lists registered workspaces without exposing filesystem roots", async () => {
    const { workspaces } = await call<{ workspaces: { workspace_id: string; name: string; status: string }[] }>(
      "list_workspaces",
      {}
    );
    expect(workspaces.map((w) => w.name).sort()).toEqual(["Flow", "Linkee"]);
    for (const workspace of workspaces) {
      expect(workspace.workspace_id).toMatch(/^[a-z0-9-]+-[0-9a-f]{8}$/);
      expect(workspace.status).toBe("available");
      expect(JSON.stringify(workspace)).not.toContain(flowRoot);
      expect(JSON.stringify(workspace)).not.toContain(linkeeRoot);
    }
  });

  it("reflects live Codex sessions as active status", async () => {
    broker.sessions.create(flowId);
    const { workspaces } = await call<{ workspaces: { workspace_id: string; status: string }[] }>(
      "list_workspaces",
      {}
    );
    const flow = workspaces.find((w) => w.workspace_id === flowId);
    const linkee = workspaces.find((w) => w.workspace_id === linkeeId);
    expect(flow?.status).toBe("active");
    expect(linkee?.status).toBe("available");
  });

  it("supports concurrent Codex sessions across two workspaces", async () => {
    broker.sessions.create(flowId);
    broker.sessions.create(linkeeId);
    const { workspaces } = await call<{ workspaces: { workspace_id: string; status: string }[] }>(
      "list_workspaces",
      {}
    );
    expect(workspaces.find((w) => w.workspace_id === flowId)?.status).toBe("active");
    expect(workspaces.find((w) => w.workspace_id === linkeeId)?.status).toBe("active");
  });
});

describe("workspace-scoped reads", () => {
  it("reads the correct project for each workspace id", async () => {
    const flow = await call<{ content: string }>("read_file", { workspace: flowId, path: "FLOW_MARKER.txt" });
    expect(flow.content).toContain("flow project");
    const linkee = await call<{ content: string }>("read_file", { workspace: linkeeId, path: "LINKEE_MARKER.txt" });
    expect(linkee.content).toContain("linkee project");
  });

  it("does not leak one workspace's files into another", async () => {
    const result = await callRaw("read_file", { workspace: linkeeId, path: "FLOW_MARKER.txt" });
    expect(result.isError).toBe(true);
    expect(jsonOf(result).error).toBe("FILE_NOT_FOUND");
    expect(textOf(result)).not.toContain("flow project");
  });

  it("fails closed when the workspace argument is missing and several are registered", async () => {
    const result = await callRaw("read_file", { path: "FLOW_MARKER.txt" });
    expect(result.isError).toBe(true);
    expect(jsonOf(result).error).toBe("WORKSPACE_REQUIRED");
  });

  it("fails closed on invented workspace ids", async () => {
    for (const invented of ["flow-deadbeef", "../../etc", "c2c_sess_fake"]) {
      const result = await callRaw("read_file", { workspace: invented, path: "hello.txt" });
      expect(result.isError).toBe(true);
      expect(jsonOf(result).error).toBe("UNKNOWN_WORKSPACE");
    }
    // empty string is treated as "no workspace specified"
    const empty = await callRaw("read_file", { workspace: "", path: "hello.txt" });
    expect(jsonOf(empty).error).toBe("WORKSPACE_REQUIRED");
  });

  it("still enforces the sensitive-file and containment policy per workspace", async () => {
    const env = await callRaw("read_file", { workspace: flowId, path: ".env" });
    expect(jsonOf(env).error).toBe("ACCESS_DENIED_SENSITIVE_FILE");

    const escape = await callRaw("read_file", { workspace: flowId, path: "../../../etc/passwd" });
    expect(jsonOf(escape).error).toBe("PATH_OUTSIDE_WORKSPACE");
  });

  it("scopes git state to the selected workspace and keeps broker identity installation-scoped", async () => {
    const flow = await call<{
      git: { isRepo: boolean };
      workspaceName: string;
      broker: { version: string; revision: string | null; profile: string | null };
      capabilities: {
        granted_scopes: string[];
        command_tools: {
          tool_names: string[];
          required_scopes: string[];
          registered_on_server: boolean;
          authorized_for_caller: boolean | null;
          unavailable_reason: string | null;
        };
      };
    }>("workspace_info", { workspace: flowId });
    expect(flow.workspaceName).toBe("Flow");
    expect(flow.git.isRepo).toBe(true);
    expect(flow.broker.version).toBe(VERSION);
    expect(flow.broker.profile).toBe(process.env.C2C_PROFILE?.trim() || null);
    expect(flow.broker.revision === null || /^[0-9a-f]{7,64}$/i.test(flow.broker.revision)).toBe(true);
    expect(flow.capabilities.command_tools).toMatchObject({
      tool_names: ["request_command", "get_command_request"],
      required_scopes: ["workspace.command"],
      registered_on_server: true,
      authorized_for_caller: false,
      unavailable_reason: "scope_missing",
    });
    expect(flow.capabilities.granted_scopes).not.toContain("workspace.command");

    const linkee = await call<{ broker: typeof flow.broker }>("workspace_info", { workspace: linkeeId });
    expect(linkee.broker).toEqual(flow.broker);
  });
});

describe("revocation and records", () => {
  it("fails closed for a revoked workspace id", async () => {
    const tempRoot = makeTmpDir("tempws");
    write(tempRoot, "hello.txt", "temp");
    const tempId = broker.registry.register({ root: tempRoot, displayName: "Tempws" }).id;
    expect((await call("read_file", { workspace: tempId, path: "hello.txt" })).content).toContain("temp");

    expect(broker.registry.remove(tempId)).toBe(true);
    const result = await callRaw("read_file", { workspace: tempId, path: "hello.txt" });
    expect(jsonOf(result).error).toBe("UNKNOWN_WORKSPACE");
    const { workspaces } = await call<{ workspaces: { workspace_id: string }[] }>("list_workspaces", {});
    expect(workspaces.map((w) => w.workspace_id)).not.toContain(tempId);
  });

  it("reads recorded execution results per workspace without executing anything", async () => {
    const flowWorkspaceId = new Workspace(flowRoot).id;
    appendExecutionRecord(flowWorkspaceId, {
      taskId: "broker-it",
      iteration: 1,
      changedFiles: ["src/index.ts"],
      tests: "3 passed",
      exitStatus: "ok",
      timestamp: new Date().toISOString(),
    });

    const flow = await call<{ available: boolean; taskId?: string }>("test_status", { workspace: flowId });
    expect(flow.available).toBe(true);
    expect(flow.taskId).toBe("broker-it");

    const linkee = await call<{ available: boolean }>("test_status", { workspace: linkeeId });
    expect(linkee.available).toBe(false);
  });
});

describe("single-workspace broker", () => {
  it("resolves the unambiguous single registered workspace without an id", async () => {
    const soloStateDir = makeTmpDir("broker-state-single");
    const soloRoot = makeTmpDir("solo");
    makeGitRepo(soloRoot);
    const solo = await startBroker({
      stateDir: soloStateDir,
      port: 0,
      persistRuntime: false,
      authStoreFile: path.join(makeTmpDir("broker-auth-single"), "store.json"),
    });
    const soloId = solo.registry.register({ root: soloRoot, displayName: "Solo" }).id;
    const tokens = solo.authStore.issueTokens({ clientId: "solo-it", scopes: ["workspace.read", "git.read"] });
    const soloClient = new Client({ name: "solo-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${solo.localBaseUrl()}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${tokens.accessToken}` } },
    });
    await soloClient.connect(transport);
    try {
      const info = await (async () => {
        const result = await soloClient.callTool({ name: "workspace_info", arguments: {} });
        return jsonOf<{ workspaceId: string }>(result);
      })();
      expect(info.workspaceId).toBe(soloId);

      // ...but an explicit wrong id still fails closed
      const wrong = await soloClient.callTool({
        name: "workspace_info",
        arguments: { workspace: "solo-00000000" },
      });
      expect(jsonOf(wrong).error).toBe("UNKNOWN_WORKSPACE");
    } finally {
      await soloClient.close();
      await solo.close();
      cleanup(soloStateDir);
      cleanup(soloRoot);
    }
  });
});

describe("broker without Linux write ownership", () => {
  it("serves read-only MCP without exposing write tools or admin routes", async () => {
    const unsupportedStateDir = makeTmpDir("broker-readonly-platform");
    const authDir = makeTmpDir("broker-readonly-auth");
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
    if (!platformDescriptor) throw new Error("process.platform descriptor is unavailable");

    let unsupportedBroker: Broker | undefined;
    let unsupportedClient: Client | undefined;
    try {
      Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });
      unsupportedBroker = await startBroker({
        stateDir: unsupportedStateDir,
        port: 0,
        persistRuntime: false,
        authStoreFile: path.join(authDir, "store.json"),
      });
    } finally {
      Object.defineProperty(process, "platform", platformDescriptor);
    }

    try {
      expect(unsupportedBroker.writeRequests).toBeUndefined();
      const tokens = unsupportedBroker.authStore.issueTokens({
        clientId: "broker-readonly-platform-test",
        scopes: ["workspace.read", "git.read", "execution.read"],
      });
      unsupportedClient = new Client({ name: "broker-readonly-platform-test", version: "1.0.0" });
      await unsupportedClient.connect(
        new StreamableHTTPClientTransport(new URL(`${unsupportedBroker.localBaseUrl()}/mcp`), {
          requestInit: { headers: { authorization: `Bearer ${tokens.accessToken}` } },
        })
      );

      const { tools } = await unsupportedClient.listTools();
      const names = tools.map((tool) => tool.name);
      expect(names).toContain("list_workspaces");
      expect(names).not.toContain("propose_patch");
      expect(names).not.toContain("propose_text_edits");
      expect(names).not.toContain("list_write_requests");
      expect(names).not.toContain("get_write_request");
      const workspaceList = await unsupportedClient.callTool({ name: "list_workspaces", arguments: {} });
      expect(workspaceList.isError).not.toBe(true);
      expect(jsonOf<{ workspaces: unknown[] }>(workspaceList).workspaces).toEqual([]);

      const adminResponse = await fetch(`${unsupportedBroker.localBaseUrl()}/admin/write-requests`);
      expect(adminResponse.status).toBe(404);
    } finally {
      await unsupportedClient?.close();
      await unsupportedBroker.close();
      cleanup(unsupportedStateDir);
      cleanup(authDir);
    }
  });
});

describe("broker admin API over HTTP", () => {
  it("accepts JSON bodies for workspace registration and removal", async () => {
    const tempRoot = makeTmpDir("admin-ws");
    write(tempRoot, "hello.txt", "hello");

    const response = await fetch(`http://127.0.0.1:${broker.port}/admin/workspace`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${broker.adminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ root: tempRoot, displayName: "AdminWs" }),
    });
    expect(response.status).toBe(200);
    const registration = (await response.json()) as { id: string; displayName: string };
    expect(registration.displayName).toBe("AdminWs");
    expect(broker.registry.get(registration.id)).not.toBeNull();

    const session = broker.sessions.create(registration.id);
    expect(broker.sessions.resolve(session.sessionId)).not.toBeNull();

    const remove = await fetch(`http://127.0.0.1:${broker.port}/admin/workspace/remove`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${broker.adminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ id: registration.id }),
    });
    expect(remove.status).toBe(200);
    const body = (await remove.json()) as { removed: boolean; sessionsEnded: number };
    expect(body.removed).toBe(true);
    expect(body.sessionsEnded).toBe(1);
    expect(broker.registry.get(registration.id)).toBeNull();
    expect(broker.sessions.resolve(session.sessionId)).toBeNull();
  });

  it("ends a session via /admin/session/end and clears active status", async () => {
    const tempRoot = makeTmpDir("admin-session-end");
    write(tempRoot, "hello.txt", "hello");
    const registration = broker.registry.register({ root: tempRoot, displayName: "EndMe" });
    const session = broker.sessions.create(registration.id);

    const { workspaces: active } = await call<{ workspaces: { workspace_id: string; status: string }[] }>(
      "list_workspaces",
      {}
    );
    expect(active.find((w) => w.workspace_id === registration.id)?.status).toBe("active");

    const end = await fetch(`http://127.0.0.1:${broker.port}/admin/session/end`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${broker.adminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ sessionId: session.sessionId }),
    });
    expect(end.status).toBe(200);
    expect(broker.sessions.resolve(session.sessionId)).toBeNull();

    const { workspaces: after } = await call<{ workspaces: { workspace_id: string; status: string }[] }>(
      "list_workspaces",
      {}
    );
    expect(after.find((w) => w.workspace_id === registration.id)?.status).toBe("available");
  });

  it("keeps admin status/session GETs observational when sessions have expired", async () => {
    const session = broker.sessions.create(flowId);
    const sessionsFile = path.join(stateDir, "workspaces", "sessions.json");
    const registryFile = path.join(stateDir, "workspaces", "registry.json");
    const sessionsBefore = fs.readFileSync(sessionsFile);
    const registryBefore = fs.readFileSync(registryFile);
    const clock = vi.spyOn(Date, "now").mockReturnValue(session.expiresAt + 1);

    try {
      const headers = { authorization: `Bearer ${broker.adminToken}` };
      const infoResponse = await fetch(`${broker.localBaseUrl()}/admin/info`, { headers });
      const workspacesResponse = await fetch(`${broker.localBaseUrl()}/admin/workspaces`, { headers });
      const sessionsResponse = await fetch(`${broker.localBaseUrl()}/admin/sessions`, { headers });

      expect(infoResponse.status).toBe(200);
      expect(workspacesResponse.status).toBe(200);
      expect(sessionsResponse.status).toBe(200);

      const info = (await infoResponse.json()) as {
        activeSessions: number;
        authorization: { state: string };
      };
      const sessions = (await sessionsResponse.json()) as { sessions: { sessionId: string }[] };
      expect(info.activeSessions).toBe(sessions.sessions.length);
      expect(info.authorization.state).toBe("authorized");
      expect(sessions.sessions.some((item) => item.sessionId === session.sessionId)).toBe(false);
      expect(fs.readFileSync(sessionsFile)).toEqual(sessionsBefore);
      expect(fs.readFileSync(registryFile)).toEqual(registryBefore);
    } finally {
      clock.mockRestore();
      broker.sessions.end(session.sessionId);
    }
  });
});

describe("broker named tunnel binding", () => {
  it("prefers the installation named-tunnel binding over a quick tunnel", async () => {
    const soloStateDir = makeTmpDir("broker-named");
    const { writeTunnelState } = await import("../src/tunnel/state.js");
    writeTunnelState({
      workspaceId: "installation",
      preference: "named",
      askedAt: new Date().toISOString(),
      provider: "cloudflare-named",
      tunnelName: "c2c-installation",
      tunnelId: "00000000-0000-0000-0000-000000000000",
      hostname: "c2c.example.com",
      zone: "example.com",
      configuredAt: new Date().toISOString(),
    });
    const soloRoot = makeTmpDir("broker-named-ws");
    write(soloRoot, "hello.txt", "hello");
    const solo = await startBroker({
      stateDir: soloStateDir,
      port: 0,
      persistRuntime: false,
      authStoreFile: path.join(makeTmpDir("broker-named-auth"), "store.json"),
    });
    try {
      expect(solo.tunnel.name).toBe("cloudflare-named");
    } finally {
      await solo.close();
      cleanup(soloStateDir);
      cleanup(soloRoot);
    }
  });
});
