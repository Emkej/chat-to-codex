import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { z } from "zod";
import { AgentRequestError, type AgentRequestService } from "../agent-requests/service.js";
import type { AgentRecord } from "../agent-requests/store.js";
import type { Workspace } from "../workspace/manager.js";
import { AGENT_SCOPE } from "../agent-requests/scope.js";

type Result = { content: { type: "text"; text: string }[]; isError?: boolean };
type Target = { workspace: Workspace; registration: { id: string } | null; worktreeId?: string };
interface Dependencies {
  service: AgentRequestService;
  resolveTarget: (args: { workspace: string; worktree?: string }) => Target | Result;
  requireScope: (auth: AuthInfo | undefined, scope: string) => Result | null;
  ok: (value: unknown) => Result;
  fail: (code: string, message: string) => Result;
}

function receipt(record: AgentRecord) {
  return { request_id: record.id, status: record.status, workspace_id: record.workspaceId,
    ...(record.worktreeId ? { worktree_id: record.worktreeId } : {}), model: record.model, effort: record.effort,
    created_at: record.createdAt, expires_at: record.expiresAt, ...(record.resolvedAt ? { resolved_at: record.resolvedAt } : {}),
    ...(record.threadId ? { thread_id: record.threadId } : {}), ...(record.turnId ? { turn_id: record.turnId } : {}),
    ...(record.summary ? { summary: record.summary } : {}) };
}

/** Remote operations never expose local approval, raw paths, or execution credentials. */
export function registerAgentTools(server: McpServer, deps: Dependencies): void {
  const target = { workspace: z.string().min(1).max(4096), worktree: z.string().min(1).max(4096).optional() };
  const authorize = (auth: AuthInfo | undefined) => deps.requireScope(auth, AGENT_SCOPE);
  const error = (cause: unknown) => cause instanceof AgentRequestError ? deps.fail(cause.code, cause.message) : deps.fail("AGENT_UNAVAILABLE", "Agent operation is unavailable.");
  server.registerTool("agent_models", { title: "List available agent models", description: "Discover supported Codex models and reasoning efforts; requires agent.task.", inputSchema: {}, annotations: { readOnlyHint: true } }, async (_args, extra) => {
    const denied = authorize(extra.authInfo); if (denied) return denied;
    try { return deps.ok({ models: await deps.service.models() }); } catch (cause) { return error(cause); }
  });
  server.registerTool("propose_agent_task", { title: "Propose an agent turn", description: "Create a proposal for an explicitly selected registered target; starts no process and requires local approval. Requires agent.task.",
    inputSchema: { ...target, prompt: z.string().min(1).max(65536), model: z.string().min(1).max(256), effort: z.string().min(1).max(128), previous_request_id: z.string().regex(/^ar_[a-f0-9]{24}$/).optional() },
    annotations: { readOnlyHint: false, destructiveHint: false } }, async (args, extra) => {
    const denied = authorize(extra.authInfo); if (denied) return denied;
    const selected = deps.resolveTarget(args); if ("content" in selected) return selected;
    if (!selected.registration) return deps.fail("AGENT_UNAVAILABLE", "An installation broker is required.");
    try { return deps.ok(receipt(deps.service.create({ workspaceId: selected.registration.id, ...(selected.worktreeId ? { worktreeId: selected.worktreeId } : {}), prompt: args.prompt, model: args.model, effort: args.effort, ...(args.previous_request_id ? { previousId: args.previous_request_id } : {}) }))); }
    catch (cause) { return error(cause); }
  });
  server.registerTool("get_agent_task", { title: "Inspect an agent turn", description: "Read bounded status and result for a selected target; requires agent.task.",
    inputSchema: { ...target, request_id: z.string().regex(/^ar_[a-f0-9]{24}$/) }, annotations: { readOnlyHint: true } }, async (args, extra) => {
    const denied = authorize(extra.authInfo); if (denied) return denied;
    const selected = deps.resolveTarget(args); if ("content" in selected) return selected;
    try {
      const record = deps.service.get(args.request_id);
      if (!selected.registration || record.workspaceId !== selected.registration.id || record.worktreeId !== selected.worktreeId) return deps.fail("AGENT_NOT_FOUND", "Agent request not found.");
      return deps.ok({ ...receipt(record), ...(deps.service.progress(record.id) ? { progress: deps.service.progress(record.id) } : {}) });
    } catch (cause) { return error(cause); }
  });
  server.registerTool("interrupt_agent_task", { title: "Interrupt an agent turn", description: "Request interruption of one already authorized turn; acknowledgement is not a terminal result. Requires agent.task.",
    inputSchema: { ...target, request_id: z.string().regex(/^ar_[a-f0-9]{24}$/) }, annotations: { readOnlyHint: false, destructiveHint: false } }, async (args, extra) => {
    const denied = authorize(extra.authInfo); if (denied) return denied;
    const selected = deps.resolveTarget(args); if ("content" in selected) return selected;
    try {
      const record = deps.service.get(args.request_id);
      if (!selected.registration || record.workspaceId !== selected.registration.id || record.worktreeId !== selected.worktreeId) return deps.fail("AGENT_NOT_FOUND", "Agent request not found.");
      await deps.service.interrupt(record.id);
      return deps.ok({ request_id: record.id, interruption_requested: true });
    } catch (cause) { return error(cause); }
  });
}
