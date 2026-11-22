import type { Command } from 'commander';
import path from 'node:path';
import { z } from 'zod';
import { getStateDir } from '../config/paths.js';
import { loadInstallationIfExists } from '../workspaces/installation.js';
import { readRuntimeState, type RuntimeState } from '../bridge/runtime.js';
import { SERVICE_NAME } from '../version.js';
import { compareInbox, type InboxItem } from '../inbox/contract.js';
import { terminalSafeJson } from '../terminal/escape.js';
import { validateInput } from '../command-requests/types.js';
import { readHistory } from './history.js';

const timestamp = z.string().refine(v => Number.isFinite(Date.parse(v)));
const common = { request_id: z.string().regex(/^(wr|cr)_[a-f0-9]{24}$/), workspace_id: z.string().min(1).max(4096),
  worktree_id: z.string().min(1).max(4096).optional(), created_at: timestamp, expires_at: timestamp };
const item = z.object({ ...common, kind: z.enum(['patch', 'command']), status: z.literal('pending'),
  summary: z.union([z.object({ file_count: z.number().int().nonnegative() }).strict(),
    z.object({ executable: z.string().max(256), reason: z.string().max(1000) }).strict()]) }).strict().superRefine((v, ctx) => {
      if (v.kind === 'patch' ? !v.request_id.startsWith('wr_') || !('file_count' in v.summary) : !v.request_id.startsWith('cr_') || !('executable' in v.summary)) ctx.addIssue({ code: 'custom', message: 'Invalid item kind' });
    });
const page = z.object({ total_pending: z.number().int().nonnegative().safe(), next_expiry_at: timestamp.nullable(), requests: z.array(item).max(100) }).strict().superRefine((v, ctx) => {
  if (v.requests.length !== Math.min(100, v.total_pending) || (v.total_pending === 0) !== (v.next_expiry_at === null) ||
    new Set(v.requests.map(x => x.request_id)).size !== v.requests.length || v.requests.some((x, i) => i > 0 && compareInbox(v.requests[i - 1] as InboxItem, x as InboxItem) > 0) ||
    v.requests.some(x => v.next_expiry_at !== null && Date.parse(x.expires_at) < Date.parse(v.next_expiry_at))) ctx.addIssue({ code: 'custom', message: 'Incomplete page' });
});
const detailBase = { request_id: common.request_id, workspace_id: common.workspace_id, worktree_id: common.worktree_id,
  created_at: timestamp, expires_at: timestamp.optional(), resolved_at: timestamp.optional(), resolution_code: z.string().max(100).optional() };
const patchDetail = z.object({ ...detailBase, kind: z.literal('patch'), status: z.enum(['pending','applied','rejected','stale','expired','failed']),
  files: z.array(z.object({ path: z.string(), action: z.enum(['create','update']), additions: z.number(), deletions: z.number() }).strict()).max(1000), diff: z.string().optional() }).strict();
const commandDetail = z.object({ ...detailBase, kind: z.literal('command'), status: z.enum(['pending','running','completed','failed','interrupted','rejected','expired']),
  expires_at: timestamp, started_at: timestamp.optional(), argv: z.array(z.string()).min(1).max(64), cwd: z.string().min(1), reason: z.string().min(1) }).strict();

export class InboxError extends Error { constructor(readonly code: string, message: string) { super(message); } }
export const unavailable = () => new InboxError('INBOX_UNAVAILABLE', 'Running broker is unavailable or its identity does not match the selected profile.');

export async function boundedFetch(runtime: RuntimeState, route: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(`http://127.0.0.1:${runtime.port}${route}`, { headers: { authorization: `Bearer ${runtime.adminToken}` }, signal, redirect: 'error' });
  if (!response.body) throw unavailable();
  const reader = response.body.getReader(), parts: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength; if (size > 8 * 1024 * 1024) throw new InboxError('INBOX_INVALID_RESPONSE', 'Broker response exceeds the output limit.');
      parts.push(value);
    }
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)));
    if (!response.ok) {
      const code = (parsed as { error?: unknown } | null)?.error;
      if (typeof code === 'string' && ['INBOX_TIMEOUT', 'INBOX_NOT_FOUND', 'INBOX_NOT_PENDING'].includes(code)) throw new InboxError(code, 'Inbox observation failed.');
      throw unavailable();
    }
    return parsed;
  } catch (error) {
    if (error instanceof InboxError) throw error;
    if (signal.aborted) throw error;
    throw new InboxError('INBOX_INVALID_RESPONSE', 'Broker returned malformed or incomplete JSON.');
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export function observedRuntime(): RuntimeState {
  const stateDir = getStateDir(), identity = loadInstallationIfExists(stateDir);
  const runtime = identity && readRuntimeState(identity.installationId, stateDir);
  if (!runtime || runtime.workspaceId !== identity!.installationId || typeof runtime.workspaceRoot !== 'string' || path.resolve(runtime.workspaceRoot) !== path.resolve(stateDir) || runtime.service !== SERVICE_NAME || !Number.isInteger(runtime.pid) || runtime.pid <= 0 ||
    !Number.isInteger(runtime.port) || runtime.port < 1 || runtime.port > 65535 || typeof runtime.adminToken !== 'string' || !runtime.adminToken || typeof runtime.startedAt !== 'string' || !Number.isFinite(Date.parse(runtime.startedAt))) throw unavailable();
  return runtime;
}

export async function verifyObservedRuntime(runtime: RuntimeState, signal: AbortSignal): Promise<void> {
  const info = await boundedFetch(runtime, '/admin/info', signal) as { service?: unknown; installationId?: unknown; pid?: unknown; startedAt?: unknown; port?: unknown };
  if (!info || info.service !== SERVICE_NAME || info.installationId !== runtime.workspaceId || info.pid !== runtime.pid || info.startedAt !== runtime.startedAt || info.port !== runtime.port) throw unavailable();
}

export async function readInbox(options: { id?: string; diff?: boolean; expectedInstallation?: string; signal?: AbortSignal; timeoutMs?: number; serialize?: boolean } = {}): Promise<unknown> {
  const startedAt = Date.now();
  if ((options.diff && !options.id?.startsWith('wr_')) || (options.id !== undefined && !/^(wr|cr)_[a-f0-9]{24}$/.test(options.id))) throw new InboxError('INBOX_INVALID_ARGUMENT', 'Use a valid request ID; --diff requires a patch ID.');
  const runtime = observedRuntime();
  if (options.expectedInstallation !== undefined && options.expectedInstallation !== runtime.workspaceId) throw unavailable();
  const controller = new AbortController(), timeoutMs = Math.max(1, Math.min(5000, options.timeoutMs ?? 5000));
  const deadline = startedAt + timeoutMs, timer = setTimeout(() => controller.abort('timeout'), Math.max(0, deadline - Date.now()));
  const cancel = () => controller.abort('cancelled');
  options.signal?.addEventListener('abort', cancel, { once: true }); if (options.signal?.aborted) cancel();
  try {
    if (Date.now() >= deadline) throw new InboxError('INBOX_TIMEOUT', 'Inbox observation exceeded its deadline.');
    const finish = (value: unknown): unknown => {
      const serialized = terminalSafeJson(value);
      if (Buffer.byteLength(serialized) > 8 * 1024 * 1024) throw new InboxError('INBOX_INVALID_RESPONSE', 'Inbox output exceeds its limit.');
      if (Date.now() >= deadline) throw new InboxError('INBOX_TIMEOUT', 'Inbox observation exceeded its deadline.');
      return options.serialize ? serialized : value;
    };
    await verifyObservedRuntime(runtime, controller.signal);
    const query = new URLSearchParams({ deadline: String(deadline), at: String(startedAt), ...(options.diff ? { diff: 'true' } : {}) });
    if (options.id) {
      const kind = options.id.startsWith('wr_') ? 'patch' : 'command';
      const raw = await boundedFetch(runtime, `/admin/inbox/${kind}/${options.id}?${query}`, controller.signal);
      const parsed = (kind === 'patch' ? patchDetail : commandDetail).safeParse(raw);
      if (!parsed.success || parsed.data.request_id !== options.id || (kind === 'patch' && options.diff && (parsed.data.status !== 'pending' || !('diff' in parsed.data) || typeof parsed.data.diff !== 'string' || Buffer.byteLength(parsed.data.diff) > 1024 * 1024)) || (!options.diff && 'diff' in parsed.data)) throw new InboxError('INBOX_INVALID_RESPONSE', 'Broker returned an invalid detail.');
      if (parsed.data.status === 'pending' && !parsed.data.expires_at) throw new InboxError('INBOX_INVALID_RESPONSE', 'Broker returned an incomplete detail.');
      if (parsed.data.kind === 'patch' && !['pending', 'expired'].includes(parsed.data.status) && !parsed.data.resolved_at) throw new InboxError('INBOX_INVALID_RESPONSE', 'Broker returned an incomplete detail.');
      if (parsed.data.kind === 'command') {
        if ((parsed.data.status !== 'pending' && parsed.data.status !== 'running' && !parsed.data.resolved_at) ||
          (parsed.data.status === 'completed' && !parsed.data.started_at)) throw new InboxError('INBOX_INVALID_RESPONSE', 'Broker returned an incomplete detail.');
        try { validateInput(parsed.data.argv, parsed.data.cwd, parsed.data.reason); }
        catch { throw new InboxError('INBOX_INVALID_RESPONSE', 'Broker returned an invalid command detail.'); }
      }
      if (Date.now() >= deadline) throw new InboxError('INBOX_TIMEOUT', 'Inbox observation exceeded its deadline.');
      return finish({ schema_version: 1, state: 'ok', captured_at: new Date(startedAt).toISOString(), request: parsed.data });
    }
    const raw = await Promise.all(['patch', 'command'].map(kind => boundedFetch(runtime, `/admin/inbox/${kind}?${query}`, controller.signal)));
    const pages = raw.map(value => page.safeParse(value));
    if (pages.some(p => !p.success)) throw new InboxError('INBOX_INVALID_RESPONSE', 'Broker returned an incomplete inbox page.');
    const [patches, commands] = pages.map(p => p.data!);
    if (patches.requests.some(r => r.kind !== 'patch') || commands.requests.some(r => r.kind !== 'command')) throw new InboxError('INBOX_INVALID_RESPONSE', 'Broker returned an invalid request kind.');
    const total = patches.total_pending + commands.total_pending;
    if (!Number.isSafeInteger(total)) throw new InboxError('INBOX_INVALID_RESPONSE', 'Broker returned an invalid count.');
    const requests = [...patches.requests, ...commands.requests].sort((a, b) => compareInbox(a as InboxItem, b as InboxItem)).slice(0, 100);
    const expiries = [patches.next_expiry_at, commands.next_expiry_at].filter((x): x is string => x !== null).sort((a,b) => Date.parse(a) - Date.parse(b));
    if (Date.now() >= deadline) throw new InboxError('INBOX_TIMEOUT', 'Inbox observation exceeded its deadline.');
    return finish({ schema_version: 1, state: 'ok', captured_at: new Date(startedAt).toISOString(), total_pending: total, requests, overflow: total > 100, next_expiry_at: expiries[0] ?? null });
  } catch (error) {
    if (error instanceof InboxError) throw error;
    if (controller.signal.aborted) throw new InboxError(controller.signal.reason === 'cancelled' ? 'INBOX_CANCELLED' : 'INBOX_TIMEOUT', 'Inbox observation was cancelled or timed out.');
    throw unavailable();
  } finally { clearTimeout(timer); controller.abort(); options.signal?.removeEventListener('abort', cancel); }
}

export function registerInboxCommand(program: Command): void {
  program.command('inbox').description('Read the global inbox from the running broker').option('--id <request-id>', 'inspect one request').option('--diff', 'include a patch diff').option('--history', 'read local request history').option('--output', 'include retained command output').option('--kind <kind>', 'filter history by kind').option('--workspace <id>', 'filter history by workspace').option('--failures', 'filter history to failures').option('--limit <count>', 'history page size').option('--cursor <cursor>', 'history page cursor').option('--expected-installation <id>', 'require the selected installation').option('--json', 'machine-readable output').action(async (options: { id?: string; diff?: boolean; history?: boolean; output?: boolean; kind?: string; workspace?: string; failures?: boolean; limit?: string; cursor?: string; expectedInstallation?: string; json?: boolean }) => {
    const controller = new AbortController(), cancel = () => controller.abort();
    process.once('SIGINT', cancel); process.once('SIGTERM', cancel);
    try {
      if (!options.json) throw new InboxError('INBOX_INVALID_ARGUMENT', 'The inbox command requires --json.');
      if (!options.history && (options.output || options.kind || options.workspace || options.failures || options.limit || options.cursor)) throw new InboxError('INBOX_INVALID_ARGUMENT', 'History options require --history.');
      const result = options.history ? await readHistory({ ...options, signal: controller.signal }) : await readInbox({ ...options, signal: controller.signal, serialize: true });
      process.stdout.write(String(result) + '\n');
    } catch (error) {
      const e = error instanceof InboxError ? error : unavailable();
      process.stdout.write(terminalSafeJson({ schema_version: 1, state: 'unavailable', error: e.code, message: e.message }) + '\n');
      process.exitCode = 1;
    } finally { process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel); }
  });
}
