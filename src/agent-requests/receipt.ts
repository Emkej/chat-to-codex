import type { AgentRecord } from "./store.js";
import type { AgentProgress } from './service.js';

/** Local detail contains the exact immutable request, not credentials or logs. */
export function localAgentDetail(record: AgentRecord, reviewToken?: string, dirty?: boolean | null, nativeObservation?: string, progress?: AgentProgress) {
  return { kind: "agent" as const, request_id: record.id, status: record.status,
    workspace_id: record.workspaceId, ...(record.worktreeId ? { worktree_id: record.worktreeId } : {}),
    target_root: record.targetRoot, prompt: record.prompt, model: record.model, effort: record.effort,
    sandbox: "workspace-write", privilege_warning: "The agent may read files outside this workspace, including Codex authentication; it may edit the workspace and run sandboxed commands.",
    created_at: record.createdAt, expires_at: record.expiresAt,
    ...(reviewToken && record.status === 'pending' ? { review_token: reviewToken } : {}),
    ...(dirty !== undefined ? { target_dirty: dirty } : {}),
    ...(nativeObservation ? { native_observed_status: nativeObservation } : {}),
    ...(progress ? { progress } : {}),
    ...(record.resolvedAt ? { resolved_at: record.resolvedAt } : {}),
    ...(record.inactiveVerifiedAt ? { inactive_verified_at: record.inactiveVerifiedAt } : {}),
    ...(record.summary ? { summary: record.summary } : {}) };
}
