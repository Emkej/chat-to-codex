import { describe, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAgentTools } from "../src/mcp/agent-tools.js";
import type { AgentRequestService } from "../src/agent-requests/service.js";
import type { Workspace } from "../src/workspace/manager.js";

describe("agent MCP boundary", () => {
  it("denies every operation without agent.task and exposes no remote approval", async () => {
    const handlers = new Map<string, (...args: any[]) => Promise<any>>();
    const server = { registerTool: (name: string, _definition: unknown, handler: (...args: any[]) => Promise<any>) => handlers.set(name, handler) } as unknown as McpServer;
    const service = { models: vi.fn(), create: vi.fn(), get: vi.fn(), interrupt: vi.fn() } as unknown as AgentRequestService;
    const denied = { content: [{ type: "text" as const, text: "denied" }], isError: true };
    registerAgentTools(server, { service, resolveTarget: () => ({ workspace: {} as Workspace, registration: { id: "ws" } }),
      requireScope: (_auth, scope) => scope === "agent.task" ? denied : null, ok: () => ({ content: [] }), fail: () => ({ content: [], isError: true }) });
    expect([...handlers.keys()].sort()).toEqual(["agent_models", "get_agent_task", "interrupt_agent_task", "propose_agent_task"]);
    for (const handler of handlers.values()) expect(await handler({}, { authInfo: { scopes: ["workspace.write", "workspace.command"] } })).toEqual(denied);
    expect(service.create).not.toHaveBeenCalled();
    expect(service.interrupt).not.toHaveBeenCalled();
  });

  it("does not disclose a request from another target or local paths and prompts", async () => {
    const handlers = new Map<string, (...args: any[]) => Promise<any>>();
    const server = { registerTool: (name: string, _definition: unknown, handler: (...args: any[]) => Promise<any>) => handlers.set(name, handler) } as unknown as McpServer;
    const record = { id: `ar_${"b".repeat(24)}`, kind: "agent", status: "pending", workspaceId: "ws", targetRoot: "/private/path", prompt: "private prompt", model: "luna", effort: "low", createdAt: "2026-11-23T00:00:00Z", expiresAt: "2026-11-23T01:00:00Z" };
    const service = { get: vi.fn(() => record), progress: vi.fn(() => ({ phase: 'command', completed_items: 2 })), interrupt: vi.fn() } as unknown as AgentRequestService;
    const result = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });
    registerAgentTools(server, { service, resolveTarget: args => ({ workspace: {} as Workspace, registration: { id: args.workspace } }),
      requireScope: () => null, ok: result, fail: (code, message) => ({ ...result({ code, message }), isError: true }) });
    const args = { workspace: "other", request_id: record.id }, extra = { authInfo: { scopes: ["agent.task"] } };
    expect((await handlers.get("get_agent_task")!(args, extra)).isError).toBe(true);
    expect((await handlers.get("interrupt_agent_task")!(args, extra)).isError).toBe(true);
    expect(service.interrupt).not.toHaveBeenCalled();
    const own = await handlers.get("get_agent_task")!({ ...args, workspace: "ws" }, extra);
    expect(own.content[0].text).not.toContain("/private/path");
    expect(own.content[0].text).not.toContain("private prompt");
    expect(JSON.parse(own.content[0].text).progress).toEqual({ phase: 'command', completed_items: 2 });
  });
});
