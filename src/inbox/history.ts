import type { WriteRequestService } from '../write-requests/service.js';
import { toReceipt, type WriteRequestRecord } from '../write-requests/types.js';
import { WriteReadBudget } from '../write-requests/read-budget.js';
import type { CommandRequestService } from '../command-requests/service.js';
import { terminal, type CommandRecord } from '../command-requests/types.js';
import { localCommandReceipt } from '../command-requests/receipt.js';
import { patchDetail } from './details.js';
import { HISTORY_RETENTION_MS } from './retention.js';
import { historySnapshot, historyVersion } from './history-cache.js';

export { HISTORY_RETENTION_MS } from './retention.js';
export type RecordType = WriteRequestRecord | CommandRecord;
type HistoryStatus = Exclude<RecordType['status'], 'pending'>;
export interface HistoryItem {
  kind: 'patch' | 'command'; request_id: string; status: HistoryStatus; workspace_id: string;
  worktree_id?: string; created_at: string; activity_at: string; exit_code?: number | null;
  summary: { file_count: number } | { executable: string; reason: string };
}
export interface HistoryOptions { kind?: 'patch' | 'command'; workspace?: string; failures?: boolean; limit: number; cursor?: string }

export function project(record: RecordType, now: number): RecordType | null {
  if (record.status === 'pending') {
    if (!record.expiresAt || Date.parse(record.expiresAt) > now) return null;
    if (Date.parse(record.expiresAt) + HISTORY_RETENTION_MS <= now) return null;
    return { ...record, status: 'expired', resolvedAt: record.expiresAt,
      resolutionCode: record.kind === 'patch' ? 'WRITE_REQUEST_EXPIRED' : 'COMMAND_REQUEST_EXPIRED' } as RecordType;
  }
  if (record.status !== 'running' && (!record.resolvedAt || Date.parse(record.resolvedAt) + HISTORY_RETENTION_MS <= now)) return null;
  return record;
}
export function item(record: RecordType): HistoryItem {
  if (!record.workspaceId || record.workspaceId.length > 4096 || (record.worktreeId !== undefined && (!record.worktreeId || record.worktreeId.length > 4096))) throw new Error('Invalid history target');
  // The durable running claim can precede the spawn event and therefore have no startedAt yet.
  const activity = record.status === 'running' ? (record.startedAt ?? record.createdAt) : record.resolvedAt;
  if (!activity || !Number.isFinite(Date.parse(activity))) throw new Error('Invalid history activity timestamp');
  return { kind: record.kind, request_id: record.id, status: record.status as HistoryStatus,
    workspace_id: record.workspaceId, ...(record.worktreeId ? { worktree_id: record.worktreeId } : {}),
    created_at: record.createdAt, activity_at: activity,
    ...(record.kind === 'command' && record.result ? { exit_code: record.result.exitCode } : {}),
    summary: record.kind === 'patch' ? { file_count: record.files.length } : { executable: record.argv[0].slice(0, 256), reason: record.reason } };
}
export function compare(a: Pick<HistoryItem, 'activity_at' | 'request_id'>, b: Pick<HistoryItem, 'activity_at' | 'request_id'>): number {
  return Date.parse(b.activity_at) - Date.parse(a.activity_at) || (a.request_id < b.request_id ? -1 : a.request_id > b.request_id ? 1 : 0);
}
function parseCursor(value: string): Pick<HistoryItem, 'activity_at' | 'request_id'> {
  if (value.length > 512 || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid cursor');
  const cursor: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  if (!cursor || typeof cursor !== 'object') throw new Error('Invalid cursor');
  const c = cursor as Record<string, unknown>;
  if (Object.keys(c).sort().join() !== 'activity_at,request_id' || typeof c.activity_at !== 'string' || !Number.isFinite(Date.parse(c.activity_at)) || typeof c.request_id !== 'string' || !/^(wr|cr|ar)_[a-f0-9]{24}$/.test(c.request_id)) throw new Error('Invalid cursor');
  return { activity_at: c.activity_at, request_id: c.request_id };
}
export function failure(r: RecordType): boolean {
  return r.kind === 'patch' ? r.status === 'failed' || r.status === 'stale' :
    r.status === 'failed' || r.status === 'interrupted' || (r.status === 'completed' && r.result?.exitCode != null && r.result.exitCode !== 0);
}
export async function historyPage(writes: WriteRequestService, commands: CommandRequestService, options: HistoryOptions, budget: WriteReadBudget, now: number) {
  const started = performance.now();
  if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 100 || (options.workspace !== undefined && (!options.workspace || options.workspace.length > 4096))) throw new Error('Invalid history filter');
  const cursor = options.cursor ? parseCursor(options.cursor) : undefined;
  const writeCatalog = writes.historyCatalog?.(), commandCatalog = commands.historyCatalog?.();
  if ((options.kind === 'command' || writeCatalog) && (options.kind === 'patch' || commandCatalog)) {
    const pages = [];
    if (!options.kind || options.kind === 'patch') pages.push(writeCatalog!.page(options.workspace, !!options.failures, cursor, options.limit + 1, now));
    if (!options.kind || options.kind === 'command') pages.push(commandCatalog!.page(options.workspace, !!options.failures, cursor, options.limit + 1, now));
    const rows = pages.flatMap(page => page.rows).sort(compare), entries = rows.slice(0, options.limit).map(row => ({...row, summary:{...row.summary}}));
    budget.check();
    if (now + (performance.now() - started) >= Math.min(...pages.map(page => page.nextBoundary))) throw new Error('History eligibility changed during observation');
    const hasMore = rows.length > options.limit, last = entries.at(-1);
    return {schema_version:1, requests:entries, has_more:hasMore,
      next_cursor:hasMore && last ? Buffer.from(JSON.stringify({activity_at:last.activity_at, request_id:last.request_id})).toString('base64url') : null};
  }
  const readers = options.kind === 'patch' ? [writes] : options.kind === 'command' ? [commands] : [writes, commands];
  const revisions = await Promise.all(readers.map(reader => historyVersion(reader, budget)));
  const entries: HistoryItem[] = [];
  let matched = 0;
  let nextCutoff = Infinity;
  const visit = (stored: RecordType) => {
    const record = project(stored, now);
    if (!record || (options.workspace !== undefined && record.workspaceId !== options.workspace) || (options.failures && !failure(record))) return;
    if (record.status !== 'running') nextCutoff = Math.min(nextCutoff, Date.parse(record.resolvedAt!) + HISTORY_RETENTION_MS);
    const entry = item(record);
    if (cursor && compare(entry, cursor) <= 0) return;
    matched++;
    const index = entries.findIndex(existing => compare(entry, existing) < 0);
    if (index < 0) { if (entries.length < options.limit) entries.push(entry); }
    else { if (entries.length === options.limit) entries.pop(); entries.splice(index, 0, entry); }
  };
  if (!options.kind || options.kind === 'patch') for (const record of await historySnapshot(writes, budget)) { budget.check(); visit(record); }
  if (!options.kind || options.kind === 'command') for (const record of await historySnapshot(commands, budget)) { budget.check(); visit(record); }
  budget.check();
  if (now + (performance.now() - started) >= nextCutoff) throw new Error('History eligibility changed during observation');
  const finalRevisions = await Promise.all(readers.map(reader => historyVersion(reader, budget)));
  budget.check();
  if (now + (performance.now() - started) >= nextCutoff) throw new Error('History eligibility changed during observation');
  if (revisions.some((revision, index) => revision !== finalRevisions[index])) throw new Error('History changed during observation');
  const hasMore = matched > entries.length, last = entries.at(-1);
  return { schema_version: 1, requests: entries, has_more: hasMore,
    next_cursor: hasMore && last ? Buffer.from(JSON.stringify({ activity_at: last.activity_at, request_id: last.request_id })).toString('base64url') : null };
}
export async function historyDetail(writes: WriteRequestService, commands: CommandRequestService, kind: 'patch' | 'command', id: string, include: boolean, budget: WriteReadBudget, now: number) {
  const started = performance.now();
  const revision = kind === 'patch' ? writes.historyRevision() : commands.historyRevision();
  const stored = kind === 'patch' ? await writes.getHistoryRecord(id, budget) : await commands.getHistoryRecord(id, budget);
  const record = stored && project(stored, now);
  if (!record) throw new Error('History record unavailable');
  budget.check();
  if (revision !== (kind === 'patch' ? writes.historyRevision() : commands.historyRevision())) throw new Error('History changed during observation');
  if (!project(stored!, now + (performance.now() - started))) throw new Error('History record unavailable');
  let result;
  if (record.kind === 'patch') result = patchDetail({ ...toReceipt(record), ...(include && record.patch !== undefined ? { patch: record.patch } : {}) });
  else {
    const { result_available_until: _publicCutoff, ...receipt } = localCommandReceipt(record, include);
    const { stdout: _stdout, stderr: _stderr, ...metadata } = receipt;
    result = { kind: 'command' as const, ...(include ? receipt : metadata) };
  }
  budget.check();
  if (!project(stored!, now + (performance.now() - started))) throw new Error('History record unavailable');
  return result;
}
