import type { CommandRecord } from '../command-requests/types.js';
import type { WriteRequestRecord } from '../write-requests/types.js';
import type { AgentMetadata } from '../agent-requests/store.js';
import { z } from 'zod';

const detailTimestamp = z.string().refine(value => Number.isFinite(Date.parse(value)));
const agentDetailBase = { request_id: z.string().regex(/^(wr|cr|ar)_[a-f0-9]{24}$/), workspace_id: z.string().min(1).max(4096),
  worktree_id: z.string().min(1).max(4096).optional(), created_at: detailTimestamp, expires_at: detailTimestamp.optional(),
  resolved_at: detailTimestamp.optional(), resolution_code: z.string().max(100).optional() };
/** Agent detail returned by the local inbox and history contracts. */
export const agentDetail = z.object({ ...agentDetailBase, kind: z.literal('agent'), status: z.enum(['pending','starting','running','completed','failed','interrupted','unknown','rejected','expired']),
  expires_at: detailTimestamp, target_root: z.string().min(1).max(4096), prompt: z.string().min(1).max(65536), model: z.string().min(1).max(256), effort: z.string().min(1).max(128),
  sandbox: z.literal('workspace-write'), privilege_warning: z.string().min(1).max(2000), inactive_verified_at: detailTimestamp.optional(), summary: z.string().max(8192).optional(), review_token: z.string().regex(/^[a-f0-9]{64}$/).optional(), target_dirty: z.boolean().nullable().optional(), native_observed_status: z.enum(['inProgress','completed','failed','interrupted']).optional(), progress: z.object({ phase: z.enum(['working','command','file_change','message']), completed_items: z.number().int().min(0).max(9999) }).strict().optional() }).strict();

export interface InboxItem {
  kind: 'patch' | 'command' | 'agent'; request_id: string; status: 'pending'; workspace_id: string;
  worktree_id?: string; created_at: string; expires_at: string;
  summary: { file_count: number; files?: Array<{ path: string; additions: number; deletions: number }> } | { executable: string; reason: string } | { agent: true };
}
export interface InboxPage { total_pending: number; next_expiry_at: string | null; requests: InboxItem[] }
export function compareInbox(a: InboxItem, b: InboxItem): number {
  return Date.parse(b.created_at) - Date.parse(a.created_at) || (a.request_id < b.request_id ? -1 : a.request_id > b.request_id ? 1 : 0);
}
export function addInboxItem(page: InboxPage, item: InboxItem): void {
  if (!item.workspace_id || item.workspace_id.length > 4096 || (item.worktree_id !== undefined && (!item.worktree_id || item.worktree_id.length > 4096))) {
    throw new Error('Inbox target metadata exceeds the observation limit.');
  }
  page.total_pending++;
  if (!page.next_expiry_at || Date.parse(item.expires_at) < Date.parse(page.next_expiry_at)) page.next_expiry_at = item.expires_at;
  const index = page.requests.findIndex((entry) => compareInbox(item, entry) < 0);
  if (index < 0) { if (page.requests.length < 100) page.requests.push(item); }
  else { if (page.requests.length === 100) page.requests.pop(); page.requests.splice(index, 0, item); }
}
export function patchInboxItem(r: WriteRequestRecord, includeFiles = false): InboxItem {
  return { kind: 'patch', request_id: r.id, status: 'pending', workspace_id: r.workspaceId,
    ...(r.worktreeId ? { worktree_id: r.worktreeId } : {}), created_at: r.createdAt, expires_at: r.expiresAt!, summary: { file_count: r.files.length,
      ...(includeFiles ? { files: r.files.map(f => ({ path: f.path, additions: f.additions, deletions: f.deletions })) } : {}) } };
}
export function commandInboxItem(r: CommandRecord): InboxItem {
  return { kind: 'command', request_id: r.id, status: 'pending', workspace_id: r.workspaceId,
    ...(r.worktreeId ? { worktree_id: r.worktreeId } : {}), created_at: r.createdAt, expires_at: r.expiresAt,
    summary: { executable: r.argv[0].slice(0, 256), reason: r.reason } };
}
export function agentInboxItem(r: AgentMetadata): InboxItem {
  return { kind: 'agent', request_id: r.id, status: 'pending', workspace_id: r.workspaceId,
    ...(r.worktreeId ? { worktree_id: r.worktreeId } : {}), created_at: r.createdAt, expires_at: r.expiresAt, summary: { agent: true } };
}
export function emptyInboxPage(): InboxPage { return { total_pending: 0, next_expiry_at: null, requests: [] }; }
