import { z } from 'zod';
import { validateInput } from '../command-requests/types.js';
import { terminalSafeJson } from '../terminal/escape.js';
import { agentDetail } from '../inbox/contract.js';
import { boundedFetch, InboxError, observedRuntime, unavailable, verifyObservedRuntime } from './inbox-client.js';

const timestamp = z.string().refine(value => Number.isFinite(Date.parse(value)));
const id = z.string().regex(/^(wr|cr|ar)_[a-f0-9]{24}$/);
const base = { request_id: id, workspace_id: z.string().min(1).max(4096), worktree_id: z.string().min(1).max(4096).optional(), created_at: timestamp };
const patchStatus = z.enum(['applied', 'rejected', 'stale', 'expired', 'failed']);
const commandStatus = z.enum(['running', 'completed', 'failed', 'interrupted', 'rejected', 'expired']);
const agentStatus = z.enum(['starting', 'running', 'unknown', 'completed', 'failed', 'interrupted', 'rejected', 'expired']);
const patchSummary = z.object({ file_count: z.number().int().nonnegative().safe() }).strict();
const commandSummary = z.object({ executable: z.string().max(256), reason: z.string().max(1000) }).strict();
const agentSummary = z.object({ agent: z.literal(true) }).strict();
const item = z.object({ ...base, kind: z.enum(['patch', 'command', 'agent']), status: z.union([patchStatus, commandStatus, agentStatus]), activity_at: timestamp,
  exit_code: z.number().int().safe().nullable().optional(), summary: z.union([patchSummary, commandSummary, agentSummary]) }).strict().superRefine((v, ctx) => {
    if (v.kind === 'patch' ? !v.request_id.startsWith('wr_') || !('file_count' in v.summary) || !patchStatus.safeParse(v.status).success || v.exit_code !== undefined :
      v.kind === 'command' ? !v.request_id.startsWith('cr_') || !('executable' in v.summary) || !commandStatus.safeParse(v.status).success :
      !v.request_id.startsWith('ar_') || !('agent' in v.summary) || !agentStatus.safeParse(v.status).success || v.exit_code !== undefined) ctx.addIssue({ code: 'custom', message: 'Invalid history item' });
  });
const page = z.object({ schema_version: z.literal(1), requests: z.array(item).max(100), has_more: z.boolean(), next_cursor: z.string().max(512).nullable() }).strict();
const cursorSchema = z.object({ activity_at: timestamp, request_id: id }).strict();
function decodeCursor(value: string): z.infer<typeof cursorSchema> {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length > 512) throw new Error('Invalid cursor');
  return cursorSchema.parse(JSON.parse(Buffer.from(value, 'base64url').toString('utf8')));
}
function compare(a: {activity_at: string; request_id: string}, b: {activity_at: string; request_id: string}): number {
  return Date.parse(b.activity_at) - Date.parse(a.activity_at) || (a.request_id < b.request_id ? -1 : a.request_id > b.request_id ? 1 : 0);
}
const detailBase = { ...base, resolved_at: timestamp.optional(), expires_at: timestamp.optional(), resolution_code: z.string().max(100).optional() };
const patch = z.object({ ...detailBase, kind: z.literal('patch'), status: patchStatus,
  files: z.array(z.object({ path: z.string().min(1).max(4096), action: z.enum(['create', 'update']), additions: z.number().int().nonnegative(), deletions: z.number().int().nonnegative() }).strict()).max(1000),
  diff: z.string().refine(v => Buffer.byteLength(v) <= 1024 * 1024).optional() }).strict();
const command = z.object({ ...detailBase, kind: z.literal('command'), status: commandStatus, expires_at: timestamp, started_at: timestamp.optional(),
  argv: z.array(z.string()).min(1).max(64), cwd: z.string().min(1).max(4 * 1024 * 1024), reason: z.string().min(1),
  exit_code: z.number().int().safe().nullable().optional(), signal: z.string().nullable().optional(),
  stdout: z.string().refine(v => Buffer.byteLength(v) <= 256 * 1024).optional(), stderr: z.string().refine(v => Buffer.byteLength(v) <= 256 * 1024).optional(),
  stdout_truncated: z.boolean().optional(), stderr_truncated: z.boolean().optional(), stdout_response_truncated: z.boolean().optional(), stderr_response_truncated: z.boolean().optional(),
  output_incomplete: z.boolean().optional(), termination: z.enum(['group', 'leader', 'absent', 'different', 'unavailable']).optional(),
  live_output: z.discriminatedUnion('state', [z.object({ state: z.literal('unavailable') }).strict(), z.object({ state: z.literal('available'),
    stdout: z.string().refine(v => Buffer.byteLength(v) <= 256 * 1024), stderr: z.string().refine(v => Buffer.byteLength(v) <= 256 * 1024),
    stdout_truncated: z.boolean(), stderr_truncated: z.boolean(), stdout_response_truncated: z.boolean(), stderr_response_truncated: z.boolean() }).strict()]).optional() }).strict();

export interface ReadHistoryOptions { id?: string; diff?: boolean; output?: boolean; liveOutput?: boolean; kind?: string; workspace?: string; failures?: boolean; limit?: string; cursor?: string; expectedInstallation?: string; signal?: AbortSignal }
export async function readHistory(options: ReadHistoryOptions): Promise<string> {
  const invalid = () => new InboxError('INBOX_INVALID_ARGUMENT', 'Invalid history arguments.');
  if ((options.id !== undefined && !id.safeParse(options.id).success) || (options.diff && !options.id?.startsWith('wr_')) ||
    ((options.output || options.liveOutput) && !options.id?.startsWith('cr_')) || (options.id && (options.kind || options.workspace || options.failures || options.limit || options.cursor)) ||
    (options.kind !== undefined && options.kind !== 'patch' && options.kind !== 'command' && options.kind !== 'agent') ||
    (options.workspace !== undefined && (!options.workspace || options.workspace.length > 4096)) ||
    (options.limit !== undefined && (!/^[1-9]\d{0,2}$/.test(options.limit) || Number(options.limit) > 100)) ||
    (options.cursor !== undefined && (!/^[A-Za-z0-9_-]+$/.test(options.cursor) || options.cursor.length > 512))) throw invalid();
  let previous: z.infer<typeof cursorSchema> | undefined;
  try { if (options.cursor) previous = decodeCursor(options.cursor); } catch { throw invalid(); }
  const started = Date.now(), deadline = started + 5000, runtime = observedRuntime();
  if (options.expectedInstallation !== undefined && options.expectedInstallation !== runtime.workspaceId) throw unavailable();
  const controller = new AbortController(), timer = setTimeout(() => controller.abort('timeout'), Math.max(0, deadline - Date.now()));
  const cancel = () => controller.abort('cancelled');
  options.signal?.addEventListener('abort', cancel, { once: true }); if (options.signal?.aborted) cancel();
  try {
    await verifyObservedRuntime(runtime, controller.signal);
    const query = new URLSearchParams({ deadline: String(deadline), at: String(started) });
    let result: unknown;
    if (options.id) {
      const kind = options.id.startsWith('wr_') ? 'patch' : options.id.startsWith('cr_') ? 'command' : 'agent';
      if (options.diff) query.set('diff', 'true'); if (options.output) query.set('output', 'true'); if (options.liveOutput) query.set('live_output', 'true');
      const raw = await boundedFetch(runtime, `/admin/inbox/history/${kind}/${options.id}?${query}`, controller.signal);
      const parsed = kind === 'patch' ? patch.safeParse(raw) : kind === 'command' ? command.safeParse(raw) : agentDetail.safeParse(raw);
      if (!parsed.success || parsed.data.request_id !== options.id || !parsed.data.request_id.startsWith(kind === 'patch' ? 'wr_' : kind === 'command' ? 'cr_' : 'ar_')) throw new InboxError('INBOX_INVALID_RESPONSE', 'Invalid history detail.');
      const detail = parsed.data;
      if (!['running', 'starting', 'unknown'].includes(detail.status) && !detail.resolved_at) throw new InboxError('INBOX_INVALID_RESPONSE', 'Incomplete history detail.');
      if (detail.kind === 'patch' && !options.diff && detail.diff !== undefined) throw new InboxError('INBOX_INVALID_RESPONSE', 'Unexpected patch body.');
      if (detail.kind === 'command') {
        if (detail.live_output && (!options.liveOutput || detail.status !== 'running')) throw new InboxError('INBOX_INVALID_RESPONSE', 'Unexpected live output.');
        if (options.liveOutput && detail.status === 'running' && !detail.live_output) throw new InboxError('INBOX_INVALID_RESPONSE', 'Missing live output state.');
        try { validateInput(detail.argv, detail.cwd, detail.reason); } catch { throw new InboxError('INBOX_INVALID_RESPONSE', 'Invalid command detail.'); }
        if (!options.output && (detail.stdout !== undefined || detail.stderr !== undefined)) throw new InboxError('INBOX_INVALID_RESPONSE', 'Unexpected output.');
        if (detail.status === 'completed' && !detail.started_at) throw new InboxError('INBOX_INVALID_RESPONSE', 'Incomplete command detail.');
        if (['completed', 'failed', 'interrupted'].includes(detail.status) && (detail.exit_code === undefined || detail.signal === undefined || detail.stdout_truncated === undefined || detail.stderr_truncated === undefined || detail.stdout_response_truncated === undefined || detail.stderr_response_truncated === undefined || detail.output_incomplete === undefined || (options.output && (detail.stdout === undefined || detail.stderr === undefined)))) throw new InboxError('INBOX_INVALID_RESPONSE', 'Incomplete command result.');
      }
      result = { schema_version: 1, state: 'ok', captured_at: new Date(started).toISOString(), request: detail };
    } else {
      query.set('limit', options.limit ?? '10');
      if (options.kind) query.set('type', options.kind); if (options.workspace) query.set('workspace', options.workspace);
      if (options.failures) query.set('failures', 'true'); if (options.cursor) query.set('cursor', options.cursor);
      const parsed = page.safeParse(await boundedFetch(runtime, `/admin/inbox/history?${query}`, controller.signal));
      if (!parsed.success) throw new InboxError('INBOX_INVALID_RESPONSE', 'Invalid history page.');
      const data = parsed.data, entries = data.requests;
      let next: z.infer<typeof cursorSchema> | undefined;
      try { if (data.next_cursor) next = decodeCursor(data.next_cursor); }
      catch { throw new InboxError('INBOX_INVALID_RESPONSE', 'Invalid history cursor.'); }
      const last = entries.at(-1);
      if (entries.length > Number(options.limit ?? '10') || data.has_more !== (data.next_cursor !== null) || (data.has_more && entries.length !== Number(options.limit ?? '10')) ||
        (next !== undefined && (!last || next.activity_at !== last.activity_at || next.request_id !== last.request_id)) ||
        new Set(entries.map(r => r.request_id)).size !== entries.length || entries.some((r, i) => (options.kind && r.kind !== options.kind) || (options.workspace && r.workspace_id !== options.workspace) ||
          (options.failures && !(r.status === 'failed' || r.status === 'stale' || r.status === 'interrupted' || (r.kind === 'command' && r.status === 'completed' && r.exit_code != null && r.exit_code !== 0))) ||
          (previous && compare(r, previous) <= 0) || (i > 0 && compare(entries[i - 1], r) >= 0))) throw new InboxError('INBOX_INVALID_RESPONSE', 'Incomplete or inconsistent history page.');
      result = { ...data, state: 'ok', captured_at: new Date(started).toISOString() };
    }
    const serialized = terminalSafeJson(result);
    if (Buffer.byteLength(serialized) > 8 * 1024 * 1024) throw new InboxError('INBOX_INVALID_RESPONSE', 'History response exceeds output limit.');
    if (Date.now() >= deadline) throw new InboxError('INBOX_TIMEOUT', 'History observation exceeded its deadline.');
    return serialized;
  } catch (error) {
    if (error instanceof InboxError) throw error;
    if (controller.signal.aborted) throw new InboxError(controller.signal.reason === 'cancelled' ? 'INBOX_CANCELLED' : 'INBOX_TIMEOUT', 'History observation was cancelled or timed out.');
    throw unavailable();
  } finally { clearTimeout(timer); controller.abort(); options.signal?.removeEventListener('abort', cancel); }
}
