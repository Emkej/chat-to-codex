import express from 'express';
import type { Server } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { AgentRequestService } from '../src/agent-requests/service.js';
import { AgentRequestStore, type AgentRecord } from '../src/agent-requests/store.js';
import { createInboxAdminRouter } from '../src/broker/inbox-admin.js';
import { TargetReservations } from '../src/broker/target-reservations.js';
import type { CommandRecord } from '../src/command-requests/types.js';
import type { CommandRequestService } from '../src/command-requests/service.js';
import type { WriteRequestRecord } from '../src/write-requests/types.js';
import type { WriteRequestService } from '../src/write-requests/service.js';
import { makeTmpDir } from './helpers.js';

type HistoryResponse = {
  error?: string;
  has_more?: boolean;
  message?: string;
  next_cursor?: string | null;
  requests?: Array<{ activity_at?: string; kind: string; request_id: string; status?: string; summary?: unknown; workspace_id?: string }>;
  schema_version?: number;
};

function patchRecord(): WriteRequestRecord {
  const now = Date.now();
  return { id: `wr_${'1'.repeat(24)}`, kind: 'patch', status: 'applied', workspaceId: 'ws', approvalMode: 'manual-local',
    files: [], preconditions: [], patch: 'private diff', createdAt: new Date(now - 5000).toISOString(), resolvedAt: new Date(now - 1000).toISOString() };
}

function commandRecord(): CommandRecord {
  const now = Date.now();
  return { id: `cr_${'2'.repeat(24)}`, kind: 'command', status: 'completed', workspaceId: 'ws', argv: ['cmd'], cwd: '.', reason: 'test',
    createdAt: new Date(now - 5000).toISOString(), expiresAt: new Date(now - 4000).toISOString(), startedAt: new Date(now - 3000).toISOString(), resolvedAt: new Date(now - 1000).toISOString(),
    result: { exitCode: 0, signal: null, stdout: 'private output', stderr: '', stdoutTruncated: false, stderrTruncated: false, outputIncomplete: false } };
}

function agentRecord(): AgentRecord {
  const now = Date.now(), stamp = new Date(now - 1000).toISOString();
  return { id: `ar_${'3'.repeat(24)}`, kind: 'agent', status: 'rejected', workspaceId: 'ws', targetRoot: '/tmp/history-route',
    prompt: 'private prompt', model: 'test', effort: 'low', createdAt: stamp, expiresAt: stamp, resolvedAt: stamp };
}

function historyServices(patch: WriteRequestRecord, command: CommandRecord) {
  const writes = { historyRevision: () => 0, visitHistory: async (_budget: unknown, visit: (record: WriteRequestRecord) => void) => visit(patch) };
  const commands = { historyRevision: () => 0, visitHistory: async (_budget: unknown, visit: (record: CommandRecord) => void) => visit(command) };
  return { writes: writes as unknown as WriteRequestService, commands: commands as unknown as CommandRequestService };
}

async function listen(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

async function requestHistory(server: Server, type?: 'patch' | 'command' | 'agent'): Promise<{ status: number; body: HistoryResponse }> {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('History test server did not bind a TCP address.');
  const url = new URL('/admin/inbox/history', `http://127.0.0.1:${address.port}`);
  url.searchParams.set('limit', '10');
  url.searchParams.set('at', String(Date.now()));
  url.searchParams.set('deadline', String(Date.now() + 5000));
  if (type) url.searchParams.set('type', type);
  const response = await fetch(url);
  return { status: response.status, body: await response.json() as HistoryResponse };
}

function appFor(writes: WriteRequestService, commands: CommandRequestService, agents: AgentRequestService, beforeRoute?: () => void) {
  const app = express();
  if (beforeRoute) app.use('/admin/inbox/history', (_req, _res, next) => { beforeRoute(); next(); });
  app.use('/admin/inbox', createInboxAdminRouter(writes, commands, (_req, _res, next) => next(), agents));
  return app;
}

describe('history HTTP route with agent service present', () => {
  it.each(['patch', 'command'] as const)('keeps the %s page when only the agent revision changes during the request', async kind => {
    const patch = patchRecord(), command = commandRecord(), agent = agentRecord();
    const agentStore = new AgentRequestStore(makeTmpDir(`history-route-${kind}`));
    agentStore.create(agent);
    const initialAgentRevision = agentStore.revision;
    const service = new AgentRequestService({ store: agentStore, reservations: new TargetReservations(), resolveTarget: () => ({ root: agent.targetRoot }) });
    let agentRowsRead = 0;
    const originalList = agentStore.list.bind(agentStore);
    vi.spyOn(agentStore, 'list').mockImplementation(() => {
      const rows = originalList();
      agentRowsRead += rows.length;
      return rows;
    });
    const { writes, commands } = historyServices(patch, command);
    const app = appFor(writes, commands, service, () => queueMicrotask(() => { agentStore.revision++; }));
    const server = app.listen(0, '127.0.0.1');
    await listen(server);
    try {
      const result = await requestHistory(server, kind);
      const expectedId = kind === 'patch' ? patch.id : command.id;
      expect({
        status: result.status,
        page: {
          schema_version: result.body.schema_version,
          requests: result.body.requests?.map(({ activity_at, kind: rowKind, request_id, status, summary, workspace_id }) => ({
            activity_at, kind: rowKind, request_id, status, summary, workspace_id,
          })),
          has_more: result.body.has_more,
          next_cursor: result.body.next_cursor,
        },
        agentRowsRead,
        agentRevisionDelta: agentStore.revision - initialAgentRevision,
      }).toEqual({
        status: 200,
        page: {
          schema_version: 1,
          requests: [{
            activity_at: kind === 'patch' ? patch.resolvedAt : command.resolvedAt,
            kind,
            request_id: expectedId,
            status: kind === 'patch' ? 'applied' : 'completed',
            summary: kind === 'patch' ? { file_count: 0 } : { executable: 'cmd', reason: 'test' },
            workspace_id: 'ws',
          }],
          has_more: false,
          next_cursor: null,
        },
        agentRowsRead: 0,
        agentRevisionDelta: 1,
      });
    } finally { await close(server); }
  });

  it.each(['agent', 'mixed'] as const)('fails closed for %s history when an agent row changes during the request', async scope => {
    const patch = patchRecord(), command = commandRecord(), agent = agentRecord();
    const agentStore = new AgentRequestStore(makeTmpDir(`history-route-${scope}`));
    agentStore.create(agent);
    const service = new AgentRequestService({ store: agentStore, reservations: new TargetReservations(), resolveTarget: () => ({ root: agent.targetRoot }) });
    let agentRowsRead = 0;
    const originalStoreList = agentStore.list.bind(agentStore);
    vi.spyOn(agentStore, 'list').mockImplementation(() => {
      const rows = originalStoreList();
      agentRowsRead += rows.length;
      return rows;
    });
    const originalAgentList = service.list.bind(service);
    vi.spyOn(service, 'list').mockImplementation(() => {
      const rows = originalAgentList();
      if (agentStore.get(agent.id)?.status === 'rejected') {
        agentStore.update({ ...agent, status: 'failed', resolvedAt: new Date().toISOString() });
      }
      return rows;
    });
    const { writes, commands } = historyServices(patch, command);
    const app = appFor(writes, commands, service);
    const server = app.listen(0, '127.0.0.1');
    await listen(server);
    try {
      const result = await requestHistory(server, scope === 'agent' ? 'agent' : undefined);
      expect({ ...result, agentRowsRead }).toEqual({ status: 503, body: { error: 'HISTORY_UNAVAILABLE', message: 'History observation failed or was incomplete.' }, agentRowsRead: 1 });
    } finally { await close(server); }
  });
});
