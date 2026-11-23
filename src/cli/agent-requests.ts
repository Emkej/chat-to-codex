import { createInterface } from "node:readline/promises";
import { z } from "zod";
import type { RuntimeState } from "../bridge/runtime.js";
import { AGENT_ID } from "../agent-requests/store.js";
import { escapeTerminalText } from "../terminal/escape.js";
import { CommandRequestCliError } from "./command-requests.js";

const detail = z.object({ kind: z.literal("agent"), request_id: z.string().regex(AGENT_ID), status: z.enum(["pending", "starting", "running", "completed", "failed", "interrupted", "unknown", "rejected", "expired"]),
  workspace_id: z.string().min(1), worktree_id: z.string().optional(), target_root: z.string().min(1), prompt: z.string().min(1), model: z.string().min(1), effort: z.string().min(1),
  sandbox: z.literal("workspace-write"), privilege_warning: z.string().min(1), created_at: z.string(), expires_at: z.string(), resolved_at: z.string().optional(), inactive_verified_at: z.string().optional(), summary: z.string().optional(), review_token: z.string().regex(/^[a-f0-9]{64}$/).optional(), target_dirty: z.boolean().nullable().optional(), native_observed_status: z.enum(['inProgress','completed','failed','interrupted']).optional(), progress: z.object({ phase: z.enum(['working','command','file_change','message']), completed_items: z.number().int().min(0).max(9999) }).strict().optional() }).strict();
export type AgentDetail = z.infer<typeof detail>;

export async function agentRequestAction(runtime: RuntimeState, id: string, action: "detail" | "approve" | "reject" | "resolve-unknown", reviewToken?: string): Promise<AgentDetail> {
  if (!AGENT_ID.test(id)) throw new CommandRequestCliError("AGENT_NOT_FOUND", "Invalid agent request ID.");
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 60_000);
  try {
    const response = await fetch(`http://127.0.0.1:${runtime.port}/admin/agent-requests/${id}${action === "detail" ? "" : `/${action}`}`, {
      method: action === "detail" ? "GET" : "POST", headers: { authorization: `Bearer ${runtime.adminToken}`, ...(["approve", "resolve-unknown"].includes(action) ? { "content-type": "application/json" } : {}) },
      ...(action === "resolve-unknown" ? { body: JSON.stringify({ verified_inactive: true }) } : action === "approve" ? { body: JSON.stringify({ review_token: reviewToken }) } : {}), signal: controller.signal, redirect: "error" });
    const json: unknown = await response.json();
    if (!response.ok) {
      const e = json as { error?: string; message?: string };
      if (action === "approve" && response.status >= 500) throw new CommandRequestCliError("AGENT_APPROVAL_UNKNOWN", "Approval outcome is unknown. Inspect the request; do not retry automatically.", response.status);
      throw new CommandRequestCliError(e.error ?? "AGENT_UNAVAILABLE", e.message ?? "Agent operation failed.", response.status);
    }
    const parsed = detail.safeParse(json);
    if (!parsed.success || parsed.data.request_id !== id || (action === "detail" && parsed.data.status === "pending" && !parsed.data.review_token)) throw new Error("Invalid agent response.");
    return parsed.data;
  } catch (error) {
    if (error instanceof CommandRequestCliError) throw error;
    throw new CommandRequestCliError(action === "approve" ? "AGENT_APPROVAL_UNKNOWN" : "AGENT_UNAVAILABLE", action === "approve" ? "Approval outcome is unknown. Inspect the request; do not retry automatically." : "Agent request is unavailable.");
  } finally { clearTimeout(timer); }
}

export function describeAgent(record: AgentDetail): void {
  const safe = escapeTerminalText;
  process.stdout.write(`Request: ${safe(record.request_id)}\nStatus: ${safe(record.status)}\nTarget: ${safe(record.workspace_id)}${record.worktree_id ? ` / ${safe(record.worktree_id)}` : ""}\nPath: ${safe(record.target_root)}\nWorktree: ${record.target_dirty === true ? "has changes" : record.target_dirty === false ? "clean" : "status unavailable"}\nModel: ${safe(record.model)} / ${safe(record.effort)}\nSandbox: ${safe(record.sandbox)}\nWarning: ${safe(record.privilege_warning)}\nPrompt:\n${safe(record.prompt, true)}\n${record.summary ? `Result summary:\n${safe(record.summary, true)}\n` : ""}`);
  if (record.native_observed_status) process.stdout.write(`Native status observed at broker startup: ${safe(record.native_observed_status)}; this does not prove descendants stopped.\n`);
}

export async function confirmAgent(record: AgentDetail): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new CommandRequestCliError("AGENT_CONFIRMATION_REQUIRED", "Agent approval requires an interactive review.");
  describeAgent(record);
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  try { return (await readline.question("Approve this exact request? [y/N] ")).trim().toLowerCase() === "y"; }
  finally { readline.close(); }
}
