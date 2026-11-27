import type { AgentRequestService } from '../agent-requests/service.js';
import type { WriteRequestService } from '../write-requests/service.js';
import type { CommandRequestService } from '../command-requests/service.js';
import type { WriteReadBudget } from '../write-requests/read-budget.js';
import { compare, historyPage, type HistoryItem } from './history.js';

type AgentRow = { kind: 'agent'; request_id: string; status: string; workspace_id: string; worktree_id?: string; created_at: string; activity_at: string; summary: { agent: true } };
type Cursor = { activity_at: string; request_id: string };
function parseCursor(raw: string): Cursor {
  if (raw.length > 512 || !/^[A-Za-z0-9_-]+$/.test(raw)) throw new Error('Invalid cursor');
  const value: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  if (!value || typeof value !== 'object') throw new Error('Invalid cursor');
  const c = value as Record<string, unknown>;
  if (Object.keys(c).sort().join() !== 'activity_at,request_id' || typeof c.activity_at !== 'string' || !Number.isFinite(Date.parse(c.activity_at)) || typeof c.request_id !== 'string' || !/^(wr|cr|ar)_[a-f0-9]{24}$/.test(c.request_id)) throw new Error('Invalid cursor');
  return { activity_at: c.activity_at, request_id: c.request_id };
}

/** Merge agent metadata into the existing ordered history without exposing prompt or summary. */
export async function historyWithAgents(writes: WriteRequestService, commands: CommandRequestService, agents: AgentRequestService,
  options: { kind?: 'patch' | 'command' | 'agent'; workspace?: string; failures?: boolean; limit: number; cursor?: string }, budget: WriteReadBudget, now: number) {
  if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 100 || (options.workspace !== undefined && (!options.workspace || options.workspace.length > 4096))) throw new Error('Invalid history filter');
  const includeAgents = options.kind === undefined || options.kind === 'agent';
  const revision = includeAgents ? agents.revision() : undefined, prior = options.cursor ? parseCursor(options.cursor) : undefined;
  const records = includeAgents ? agents.list() : [];
  const rows: AgentRow[] = [];
  for (const record of records) {
    budget.check();
    if (record.status === 'pending' || (options.workspace && record.workspaceId !== options.workspace) ||
      (options.failures && !['failed', 'interrupted'].includes(record.status))) continue;
    const activity = record.resolvedAt ?? record.inactiveVerifiedAt ?? record.createdAt;
    const row: AgentRow = { kind: 'agent', request_id: record.id, status: record.status, workspace_id: record.workspaceId,
      ...(record.worktreeId ? { worktree_id: record.worktreeId } : {}), created_at: record.createdAt, activity_at: activity, summary: { agent: true } };
    if (!prior || compare(row, prior) > 0) rows.push(row);
  }
  const old = options.kind === 'agent' ? { requests: [] as HistoryItem[], has_more: false } :
    await historyPage(writes, commands, { ...options, kind: options.kind }, budget, now);
  budget.check();
  if (includeAgents && revision !== agents.revision()) throw new Error('Agent history changed during observation');
  const combined = [...old.requests, ...rows].sort(compare), selected = combined.slice(0, options.limit), last = selected.at(-1);
  const hasMore = old.has_more || combined.length > options.limit;
  return { schema_version: 1, requests: selected, has_more: hasMore,
    next_cursor: hasMore && last ? Buffer.from(JSON.stringify({ activity_at: last.activity_at, request_id: last.request_id })).toString('base64url') : null };
}
