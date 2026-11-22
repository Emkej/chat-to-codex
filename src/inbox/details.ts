import type { CommandRecord } from "../command-requests/types.js";
import type { WriteRequestDetails } from "../write-requests/service.js";

export function patchDetail(r: WriteRequestDetails) {
  return { kind: "patch" as const, request_id: r.id, status: r.status, workspace_id: r.workspaceId,
    ...(r.worktreeId ? { worktree_id: r.worktreeId } : {}), created_at: r.createdAt,
    ...(r.expiresAt ? { expires_at: r.expiresAt } : {}), ...(r.resolvedAt ? { resolved_at: r.resolvedAt } : {}),
    ...(r.resolutionCode ? { resolution_code: r.resolutionCode } : {}),
    files: r.files.map(f => ({ path: f.path, action: f.operation, additions: f.additions, deletions: f.deletions })),
    ...(r.patch !== undefined ? { diff: r.patch } : {}) };
}

export function commandDetail(r: CommandRecord) {
  return { kind: "command" as const, request_id: r.id, status: r.status, workspace_id: r.workspaceId,
    ...(r.worktreeId ? { worktree_id: r.worktreeId } : {}), created_at: r.createdAt, expires_at: r.expiresAt,
    ...(r.resolvedAt ? { resolved_at: r.resolvedAt } : {}), ...(r.startedAt ? { started_at: r.startedAt } : {}),
    ...(r.resolutionCode ? { resolution_code: r.resolutionCode } : {}), argv: r.argv, cwd: r.cwd, reason: r.reason };
}
