import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startBroker, type Broker } from '../src/broker/server.js';
import { readHistory } from '../src/cli/history.js';
import { WriteRequestStore, terminalRecord } from '../src/write-requests/store.js';
import { isolateStateDir } from './helpers.js';

let broker: Broker | undefined;
afterEach(async () => { await broker?.close(); broker = undefined; });
describe('history CLI', () => {
  it('uses a verified running broker and preserves explicit diff and pagination boundaries', async () => {
    const state = isolateStateDir();
    broker = await startBroker({ stateDir: state, port: 0, authStoreFile: path.join(state, 'auth.json') });
    const store = (broker.writeRequests as any).store as WriteRequestStore, now = new Date().toISOString();
    for (let i = 0; i < 12; i++) store.create(terminalRecord({ id: `wr_${i.toString(16).padStart(24, '0')}`, kind: 'patch', status: 'pending', workspaceId: 'ws', approvalMode: 'manual-local', files: [], preconditions: [], patch: 'private diff', createdAt: now, expiresAt: now }, 'rejected', now));
    const installation = broker.installation.installationId;
    const first = JSON.parse(await readHistory({ expectedInstallation: installation }));
    expect(first).toMatchObject({ schema_version: 1, state: 'ok', has_more: true });
    expect(first.requests).toHaveLength(10); expect(JSON.stringify(first)).not.toContain('private diff');
    const second = JSON.parse(await readHistory({ expectedInstallation: installation, cursor: first.next_cursor }));
    expect(second.requests).toHaveLength(2);
    const target = first.requests[0].request_id;
    expect(JSON.parse(await readHistory({ id: target, expectedInstallation: installation })).request).not.toHaveProperty('diff');
    const run = promisify(execFile);
    const result = await run(process.execPath, ['--import', 'tsx', path.resolve('src/cli/index.ts'), 'inbox', '--history', '--id', target, '--diff', '--expected-installation', installation, '--json'], { env: { ...process.env, C2C_STATE_DIR: state } });
    expect(JSON.parse(result.stdout).request.diff).toBe('private diff');
    const commandStore = (broker.commandRequests as any).options.store, commandId = `cr_${'a'.repeat(24)}`;
    commandStore.create({ id: commandId, kind: 'command', status: 'completed', workspaceId: 'ws', argv: ['echo', 'literal arg'], cwd: '.', reason: 'check', createdAt: now, expiresAt: now, startedAt: now, resolvedAt: now,
      result: { exitCode: 1, signal: null, stdout: 'retained stdout', stderr: 'retained stderr', stdoutTruncated: true, stderrTruncated: false, outputIncomplete: false } });
    const detail = JSON.parse(await readHistory({ id: commandId, output: true, expectedInstallation: installation }));
    expect(detail.request).toMatchObject({ argv: ['echo', 'literal arg'], stdout: 'retained stdout', stderr: 'retained stderr', stdout_truncated: true, stdout_response_truncated: false, exit_code: 1 });
    expect(JSON.parse(await readHistory({ id: commandId, expectedInstallation: installation })).request).not.toHaveProperty('stdout');
    expect(JSON.parse(await readHistory({ failures: true, expectedInstallation: installation })).requests.map((r: {request_id: string}) => r.request_id)).toEqual([commandId]);
    const runningId = `cr_${'b'.repeat(24)}`;
    commandStore.create({ id: runningId, kind: 'command', status: 'running', workspaceId: 'ws', argv: ['echo'], cwd: '.', reason: 'check', createdAt: now, expiresAt: now });
    expect(JSON.parse(await readHistory({ id: runningId, expectedInstallation: installation })).request).not.toHaveProperty('live_output');
    const running = await run(process.execPath, ['--import', 'tsx', path.resolve('src/cli/index.ts'), 'inbox', '--history', '--id', runningId, '--live-output', '--expected-installation', installation, '--json'], { env: { ...process.env, C2C_STATE_DIR: state } });
    expect(JSON.parse(running.stdout).request.live_output).toEqual({state: 'unavailable'});
    await expect(readHistory({ expectedInstallation: 'c2c_inst_0000000000000000000000' })).rejects.toMatchObject({ code: 'INBOX_UNAVAILABLE' });
    await expect(readHistory({ id: target, output: true })).rejects.toMatchObject({ code: 'INBOX_INVALID_ARGUMENT' });
    await expect(readHistory({ id: target, liveOutput: true })).rejects.toMatchObject({ code: 'INBOX_INVALID_ARGUMENT' });
    await expect(readHistory({ limit: '101' })).rejects.toMatchObject({ code: 'INBOX_INVALID_ARGUMENT' });
    const original = globalThis.fetch;
    let forged: unknown = { schema_version: 1, requests: [{ ...first.requests[0], diff: 'leak' }], has_more: false, next_cursor: null };
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => String(url).includes('/admin/inbox/history?')
      ? Promise.resolve(new Response(JSON.stringify(forged)))
      : original(url, init));
    try {
      await expect(readHistory({ expectedInstallation: installation })).rejects.toMatchObject({ code: 'INBOX_INVALID_RESPONSE' });
      forged = { schema_version: 1, requests: first.requests, has_more: true, next_cursor: Buffer.from(JSON.stringify({ activity_at: first.requests[0].activity_at, request_id: first.requests[0].request_id })).toString('base64url') };
      await expect(readHistory({ expectedInstallation: installation })).rejects.toMatchObject({ code: 'INBOX_INVALID_RESPONSE' });
      forged = { schema_version: 1, requests: [first.requests[0]], has_more: false, next_cursor: null };
      await expect(readHistory({ expectedInstallation: installation, cursor: first.next_cursor })).rejects.toMatchObject({ code: 'INBOX_INVALID_RESPONSE' });
    }
    finally { spy.mockRestore(); }
  }, 15000);
});
