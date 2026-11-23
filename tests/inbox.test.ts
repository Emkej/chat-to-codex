import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startBroker, type Broker } from '../src/broker/server.js';
import { readInbox } from '../src/cli/inbox.js';
import { readHistory } from '../src/cli/history.js';
import { createDesktopTestRequest } from '../src/cli/desktop-test-request.js';
import { WriteRequestStore, terminalRecord } from '../src/write-requests/store.js';
import type { WriteRequestRecord } from '../src/write-requests/types.js';
import { CommandRequestStore } from '../src/command-requests/store.js';
import { isolateStateDir, makeTmpDir } from './helpers.js';

let broker: Broker | undefined;
afterEach(async () => { await broker?.close(); broker = undefined; vi.restoreAllMocks(); });
const id = (prefix: string, i: number) => prefix + '_' + i.toString(16).padStart(24, '0');
const date = (offset: number) => new Date(Date.now() + offset).toISOString();
function patch(i: number, expires = date(3600000)): WriteRequestRecord {
  return { id: id('wr', i), kind: 'patch', status: 'pending', workspaceId: i % 2 ? 'ws-b' : 'ws-a',
    ...(i % 2 ? { worktreeId: 'wt-b' } : {}), approvalMode: 'manual-local', files: [], preconditions: [],
    patch: 'diff payload', createdAt: date(-i * 1000), expiresAt: expires };
}
function snapshot(dir: string) {
  return Object.fromEntries(fs.readdirSync(dir).sort().map(name => [name, createHash('sha256').update(fs.readFileSync(path.join(dir, name))).digest('hex')]));
}
function stateSnapshot(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile()) result[path.relative(root, file)] = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    }
  };
  visit(root);
  return result;
}
async function fixture() {
  const state = isolateStateDir();
  broker = await startBroker({ stateDir: state, port: 0, authStoreFile: path.join(state, 'auth.json') });
  // Seed through the broker-owned store, the single writer for this installation.
  return { state, writes: (broker.writeRequests as any).store as WriteRequestStore,
    commands: (broker.commandRequests as any).options.store as CommandRequestStore };
}
function command(i: number, expiresAt = date(3600000)) {
  return { id: id('cr', i), kind: 'command' as const, status: 'pending' as const, workspaceId: i % 2 ? 'ws-b' : 'ws-a',
    ...(i % 2 ? { worktreeId: 'wt-b' } : {}), argv: ['echo', 'literal arg'], cwd: '.', reason: 'test', createdAt: date(-i * 1000), expiresAt };
}

describe('read-only global inbox', () => {
  it('includes agent requests without exposing their prompt in the summary', async () => {
    await fixture();
    const root = makeTmpDir('agent-inbox-target');
    const workspaceId = broker!.registry.register({ root }).id;
    const request = broker!.agentRequests!.create({ workspaceId, prompt: 'synthetic private prompt', model: 'gpt-6-luna', effort: 'low' });
    const inbox = await readInbox() as any;
    expect(inbox).not.toHaveProperty('agent_coverage_verified');
    expect(await readInbox({ includeAgentCoverage: true })).toMatchObject({ agent_coverage_verified: true });
    const run = promisify(execFile);
    const cli = await run(process.execPath, ['--import', 'tsx', path.resolve('src/cli/index.ts'), 'inbox', '--include-agent-coverage', '--json']);
    expect(JSON.parse(cli.stdout)).toMatchObject({ agent_coverage_verified: true });
    expect(inbox.requests).toContainEqual(expect.objectContaining({ kind: 'agent', request_id: request.id, summary: { agent: true } }));
    expect(JSON.stringify(inbox)).not.toContain('synthetic private prompt');
    const detail = (await readInbox({ id: request.id }) as any).request;
    expect(detail).toMatchObject({ kind: 'agent', prompt: 'synthetic private prompt', target_root: root, sandbox: 'workspace-write' });
    expect((await fetch(`${broker!.localBaseUrl()}/admin/agent-requests/${request.id}`)).status).toBe(404);
    broker!.agentRequests!.reject(request.id);
    const history = JSON.parse(await readHistory({ limit: '10' }));
    expect(history.requests).toContainEqual(expect.objectContaining({ kind: 'agent', request_id: request.id, status: 'rejected' }));
    expect(JSON.stringify(history)).not.toContain('synthetic private prompt');
    const historical = JSON.parse(await readHistory({ id: request.id }));
    expect(historical.request).toMatchObject({ kind: 'agent', prompt: 'synthetic private prompt' });
  });
  it('serves local history only through the admin guard with opt-in retained patch', async () => {
    const { writes } = await fixture();
    writes.create(terminalRecord(patch(3), 'rejected', date(-1000)));
    const query = () => `deadline=${Date.now() + 4000}&at=${Date.now()}`;
    const base = broker!.localBaseUrl() + '/admin/inbox/history';
    expect((await fetch(`${base}?${query()}&limit=10`)).status).toBe(404);
    const headers = { authorization: `Bearer ${broker!.adminToken}` };
    const listing = await fetch(`${base}?${query()}&limit=10`, { headers });
    expect(listing.status).toBe(200);
    const page = await listing.json();
    expect(page.requests).toHaveLength(1);
    expect(JSON.stringify(page)).not.toContain('diff payload');
    const detail = await fetch(`${base}/patch/${id('wr', 3)}?${query()}&diff=true`, { headers });
    expect(await detail.json()).toMatchObject({ status: 'rejected', diff: 'diff payload' });
    expect((await fetch(`${base}?${query()}&limit=10&failures=invalid`, { headers })).status).toBe(503);
    const cutoffRecord = terminalRecord(patch(5), 'rejected', new Date(Date.now() - 30 * 24 * 60 * 60 * 1000 - 1000).toISOString());
    writes.create(cutoffRecord);
    const backdated = `deadline=${Date.now() + 4000}&at=${Date.now() - 2000}`;
    expect((await fetch(`${base}/patch/${cutoffRecord.id}?${backdated}&diff=true`, { headers })).status).toBe(503);
  });
  it('creates isolated test patches for the verified installation without applying them', async () => {
    const { state } = await fixture();
    const installation = broker!.installation.installationId;
    const root = path.join('/tmp', `c2c-desktop-test-${installation}`);
    try {
      await expect(createDesktopTestRequest('c2c_inst_0000000000000000000000')).rejects.toThrow();
      expect(fs.existsSync(root)).toBe(false);
      const first = await createDesktopTestRequest(installation);
      const second = await createDesktopTestRequest(installation);
      const run = promisify(execFile);
      const command = await run(process.execPath, ['--import', 'tsx', path.resolve('src/cli/index.ts'), 'desktop-test-request', '--expected-installation', installation, '--json'], {env: {...process.env, C2C_STATE_DIR: state}});
      const created = JSON.parse(command.stdout);
      expect(created).toMatchObject({schema_version: 1, state: 'created'});
      expect(created.request_id).toMatch(/^wr_[a-f0-9]{24}$/);
      expect(first).not.toBe(second);
      const inbox = await readInbox() as any;
      expect(inbox.requests.filter((item: any) => item.request_id === first || item.request_id === second)).toHaveLength(2);
      const detail = (await readInbox({id: first, diff: true}) as any).request;
      expect(detail.status).toBe('pending');
      expect(detail.diff).toContain('This is a C2C desktop test request.');
      expect(fs.readdirSync(root)).toEqual([]);
      expect(broker!.registry.list().filter(item => item.canonicalRoot === root)).toHaveLength(1);
    } finally { fs.rmSync(root, {recursive: true, force: true}); }
  }, 15000);
  it('rejects a different installation before observations or actions', async () => {
    const { state } = await fixture();
    const root = makeTmpDir('identity-target');
    const workspaceId = broker!.registry.register({ root }).id;
    const request = await broker!.commandRequests!.create({ workspaceId, argv: ['/usr/bin/true'], cwd: '.', reason: 'identity test' });
    const actual = broker!.installation.installationId;
    const wrong = 'c2c_inst_0000000000000000000000';
    expect((await readInbox({id:request.id, expectedInstallation:actual}) as any).request.status).toBe('pending');
    await expect(readInbox({id:request.id, expectedInstallation:wrong})).rejects.toMatchObject({code:'INBOX_UNAVAILABLE'});
    const run = promisify(execFile);
    for (const action of ['approve', 'reject']) {
      await expect(run(process.execPath, ['--import', 'tsx', path.resolve('src/cli/index.ts'), action, request.id, '--existing-broker', '--expected-installation', wrong, '--json'], {env:{...process.env, C2C_STATE_DIR:state}})).rejects.toMatchObject({code:1});
      expect((await readInbox({id:request.id}) as any).request.status).toBe('pending');
    }
  }, 15000);
  it('merges all targets, exact overflow and expiry, then reconciles details without changing records', async () => {
    const { state, writes, commands } = await fixture();
    const denied = await fetch(broker!.localBaseUrl() + '/admin/inbox/patch?deadline=' + (Date.now() + 1000) + '&at=' + Date.now());
    expect(denied.status).toBe(404);
    for (let i = 0; i < 105; i++) commands.create(command(i, i === 104 ? date(10000) : date(3600000)));
    commands.create(command(106, date(-1000)));
    writes.create(patch(0)); writes.create(patch(1)); writes.create(patch(2, date(-1000)));
    writes.create(terminalRecord(patch(3), 'rejected', date(-1000)));
    const before = [snapshot(writes.directory), snapshot(commands.directory)], beforeState = stateSnapshot(state);
    const result = await readInbox() as any;
    expect(result).toMatchObject({ schema_version: 1, state: 'ok', total_pending: 107, overflow: true });
    expect(result.requests).toHaveLength(100);
    expect(result.requests.some((r: any) => r.kind === 'patch')).toBe(true);
    expect(result.requests.some((r: any) => r.kind === 'command' && r.worktree_id === 'wt-b')).toBe(true);
    expect(result.next_expiry_at).toBe(commands.get(id('cr', 104))!.expiresAt);
    expect(JSON.stringify(result)).not.toContain('diff payload'); expect(JSON.stringify(result)).not.toContain('literal arg');
    expect((await readInbox({ id: id('wr', 0), diff: true }) as any).request.diff).toBe('diff payload');
    expect((await readInbox({ id: id('wr', 3) }) as any).request.status).toBe('rejected');
    expect((await readInbox({ id: id('wr', 2) }) as any).request.status).toBe('expired');
    await expect(readInbox({ id: id('wr', 2), diff: true })).rejects.toMatchObject({ code: 'INBOX_NOT_PENDING' });
    expect((await readInbox({ id: id('cr', 0) }) as any).request).toMatchObject({ argv: ['echo', 'literal arg'], cwd: '.', reason: 'test' });
    expect((await readInbox({ id: id('cr', 106) }) as any).request.status).toBe('expired');
    expect([snapshot(writes.directory), snapshot(commands.directory)]).toEqual(before);
    expect(stateSnapshot(state)).toEqual(beforeState);
    await broker!.commandRequests!.reject(id('cr', 0));
    expect((await readInbox({ id: id('cr', 0) }) as any).request.status).toBe('rejected');
  });
  it('returns the complete maximum-size patch without adding it to summaries', async () => {
    const { writes } = await fixture();
    const content = 'x'.repeat(1024 * 1024);
    writes.create({ ...patch(1), patch: content });
    const summary = await readInbox() as any;
    expect(JSON.stringify(summary)).not.toContain(content);
    expect((await readInbox({ id: id('wr', 1), diff: true }) as any).request.diff).toBe(content);
  });
  it('fails closed for corrupt records, stopped broker and a mismatched runtime', async () => {
    const { state, commands } = await fixture();
    (broker!.commandRequests as any).catalog = undefined; // Exercise validated traversal fallback.
    fs.writeFileSync(path.join(commands.directory, id('cr', 1) + '.json'), '{}');
    await expect(readInbox()).rejects.toMatchObject({ code: 'INBOX_UNAVAILABLE' });
    const runtimeDir = path.join(state, 'runtime'), runtime = path.join(runtimeDir, fs.readdirSync(runtimeDir).find(x => x.endsWith('.json'))!);
    const saved = fs.readFileSync(runtime, 'utf8'), parsed = JSON.parse(saved); parsed.pid++;
    fs.writeFileSync(runtime, JSON.stringify(parsed));
    await expect(readInbox()).rejects.toMatchObject({ code: 'INBOX_UNAVAILABLE' });
    parsed.pid--; parsed.workspaceRoot = path.join(state, 'other-profile'); fs.writeFileSync(runtime, JSON.stringify(parsed));
    await expect(readInbox()).rejects.toMatchObject({ code: 'INBOX_UNAVAILABLE' });
    fs.writeFileSync(runtime, saved); await broker!.close(); broker = undefined;
    await expect(readInbox()).rejects.toMatchObject({ code: 'INBOX_UNAVAILABLE' });
  });
  it('distinguishes cancellation and rejects invalid options before broker access', async () => {
    await fixture();
    const controller = new AbortController(); controller.abort();
    await expect(readInbox({ signal: controller.signal })).rejects.toMatchObject({ code: 'INBOX_CANCELLED' });
    await expect(readInbox({ id: id('cr', 0), diff: true })).rejects.toMatchObject({ code: 'INBOX_INVALID_ARGUMENT' });
    await expect(readInbox({ id: '' })).rejects.toMatchObject({ code: 'INBOX_INVALID_ARGUMENT' });
  });
  it('returns the JSON contract through the actual CLI and does not fall back to another profile', async () => {
    const { state } = await fixture();
    const run = promisify(execFile);
    const entry = path.resolve('src/cli/index.ts');
    const env = { ...process.env, C2C_STATE_DIR: state };
    const result = await run(process.execPath, ['--import', 'tsx', entry, 'inbox', '--json'], { env });
    expect(JSON.parse(result.stdout)).toMatchObject({ schema_version: 1, state: 'ok', total_pending: 0, overflow: false, next_expiry_at: null });
    const isolated = { ...env, C2C_STATE_DIR: path.join(state, 'wrong-profile') };
    try {
      await run(process.execPath, ['--import', 'tsx', entry, 'inbox', '--json'], { env: isolated });
      throw new Error('Expected a nonzero exit');
    } catch (error) {
      const result = error as { code: number; stdout: string };
      expect(result.code).toBe(1); expect(JSON.parse(result.stdout)).toMatchObject({ schema_version: 1, state: 'unavailable', error: 'INBOX_UNAVAILABLE' });
      expect(fs.existsSync(isolated.C2C_STATE_DIR)).toBe(false);
    }
  });
  it('reconciles real CLI actions by the same ID against an isolated broker', async () => {
    const { state } = await fixture();
    const root = makeTmpDir('inbox-action-target');
    fs.writeFileSync(path.join(root, 'file.txt'), 'before\n');
    const workspaceId = broker!.registry.register({ root }).id;
    const patchRequest = await broker!.writeRequests!.createManualRequest({ workspaceId,
      patch: '--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-before\n+after\n' });
    const commandRequest = await broker!.commandRequests!.create({ workspaceId,
      argv: ['/usr/bin/true'], cwd: '.', reason: 'isolated test' });
    const rejectedRequest = await broker!.commandRequests!.create({ workspaceId,
      argv: ['/usr/bin/true'], cwd: '.', reason: 'isolated rejection' });
    const run = promisify(execFile);
    const act = async (action: 'approve' | 'reject', requestId: string) => {
      const result = await run(process.execPath, ['--import', 'tsx', path.resolve('src/cli/index.ts'), action, requestId, '--existing-broker', '--json'],
        { env: { ...process.env, C2C_STATE_DIR: state } });
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: true });
    };
    await act('approve', patchRequest.id);
    expect((await readInbox({ id: patchRequest.id }) as any).request).toMatchObject({ request_id: patchRequest.id, status: 'applied' });
    expect(fs.readFileSync(path.join(root, 'file.txt'), 'utf8')).toBe('after\n');
    await act('approve', commandRequest.id);
    expect(['running', 'completed']).toContain((await readInbox({ id: commandRequest.id }) as any).request.status);
    await act('reject', rejectedRequest.id);
    expect((await readInbox({ id: rejectedRequest.id }) as any).request).toMatchObject({ request_id: rejectedRequest.id, status: 'rejected' });
  }, 15000);
  it('refuses broker-only actions when no broker is running without creating state', async () => {
    const state = path.join(makeTmpDir('action-unavailable'), 'missing');
    const run = promisify(execFile), entry = path.resolve('src/cli/index.ts');
    for (const action of ['approve', 'reject']) {
      try {
        await run(process.execPath, ['--import', 'tsx', entry, action, id('cr', 1), '--existing-broker', '--json'], { env: { ...process.env, C2C_STATE_DIR: state } });
        throw new Error('Expected nonzero exit');
      } catch (error) {
        expect((error as { code: number }).code).toBe(1);
        expect(JSON.parse((error as { stdout: string }).stdout)).toMatchObject({ ok: false });
      }
      expect(fs.existsSync(state)).toBe(false);
    }
  }, 10000);
  it('uses the actual c2ct test profile even when a different state override is inherited', async () => {
    const home = makeTmpDir('inbox-home'), state = path.join(home, 'profiles', 'test');
    fs.mkdirSync(state, { recursive: true });
    broker = await startBroker({ stateDir: state, port: 0, authStoreFile: path.join(state, 'auth.json') });
    const result = await promisify(execFile)(process.execPath, [path.resolve('bin/c2ct.js'), 'inbox', '--json'], {
      env: { ...process.env, C2C_HOME: home, C2C_STATE_DIR: path.join(home, 'wrong') },
    });
    expect(JSON.parse(result.stdout)).toMatchObject({ schema_version: 1, state: 'ok', total_pending: 0 });
    expect(fs.existsSync(path.join(home, 'wrong'))).toBe(false);
  });
  it('rejects partial and malformed broker responses and reports a timeout', async () => {
    await fixture();
    const realFetch = globalThis.fetch;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input).includes('/admin/info')) return realFetch(input, init);
      return new Response('{"total_pending":1,"requests":[]}', { status: 200 });
    });
    await expect(readInbox()).rejects.toMatchObject({ code: 'INBOX_INVALID_RESPONSE' });
    spy.mockImplementation(async (input, init) => {
      if (String(input).includes('/admin/info')) return realFetch(input, init);
      return Response.json({ kind: 'command', request_id: id('cr', 0), status: 'completed', workspace_id: 'ws',
        created_at: date(-2000), expires_at: date(1000), argv: ['echo'], cwd: '.', reason: 'test' });
    });
    await expect(readInbox({ id: id('cr', 0) })).rejects.toMatchObject({ code: 'INBOX_INVALID_RESPONSE' });
    spy.mockImplementation(async (input, init) => {
      if (String(input).includes('/admin/info')) return realFetch(input, init);
      return new Response('{broken', { status: 200 });
    });
    await expect(readInbox()).rejects.toMatchObject({ code: 'INBOX_INVALID_RESPONSE' });
    spy.mockImplementation(async (input, init) => {
      if (String(input).includes('/admin/info')) return realFetch(input, init);
      return new Promise<Response>((_resolve, reject) => {
        const signal = init!.signal!;
        if (signal.aborted) reject(new Error('aborted'));
        else signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    });
    await expect(readInbox({ timeoutMs: 100 })).rejects.toMatchObject({ code: 'INBOX_TIMEOUT' });
  });
  it('yields during command history traversal and can cancel without altering records', async () => {
    const { commands } = await fixture();
    (broker!.commandRequests as any).catalog = undefined; // Exercise traversal and its cancellation.
    const out = 'x'.repeat(256 * 1024);
    for (let i = 0; i < 160; i++) {
      const base = command(i);
      commands.create({ ...base, status: 'completed', startedAt: date(-1000), resolvedAt: date(-500),
        result: { exitCode: 0, signal: null, stdout: out, stderr: out, stdoutTruncated: false, stderrTruncated: false, outputIncomplete: false } });
    }
    const before = snapshot(commands.directory), start = performance.now();
    let ticks = 0, maxDelay = 0, last = performance.now();
    const interval = setInterval(() => { const now = performance.now(); ticks++; maxDelay = Math.max(maxDelay, now - last); last = now; }, 10);
    try {
      const result = await readInbox() as any;
      expect(result.total_pending).toBe(0); expect(ticks).toBeGreaterThan(0); expect(maxDelay).toBeLessThan(500);
      const detail = (await readInbox({ id: id('cr', 0) }) as any).request;
      expect(detail.status).toBe('completed'); expect(detail).not.toHaveProperty('stdout'); expect(JSON.stringify(detail)).not.toContain(out);
      console.log(`inbox async scan: ${Math.round(performance.now() - start)}ms; max timer interval ${Math.round(maxDelay)}ms; ticks ${ticks}`);
      const controller = new AbortController();
      const pending = readInbox({ signal: controller.signal });
      setTimeout(() => controller.abort(), 20);
      await expect(pending).rejects.toMatchObject({ code: 'INBOX_CANCELLED' });
      expect(snapshot(commands.directory)).toEqual(before);
    } finally { clearInterval(interval); }
  }, 15000);
  it('times out a delayed real store traversal and permits a clean subsequent scan', async () => {
    const { commands } = await fixture(); commands.create(command(0));
    const before = snapshot(commands.directory), original = CommandRequestStore.prototype.getObserved;
    const spy = vi.spyOn(CommandRequestStore.prototype, 'getObserved').mockImplementation(async function (...args) {
      await new Promise(resolve => setTimeout(resolve, 40));
      return original.apply(this, args);
    });
    await expect(broker!.commandRequests!.observeInbox({ timeoutMs: 10 })).rejects.toMatchObject({ code: 'WRITE_READ_UNAVAILABLE' });
    spy.mockRestore();
    expect((await broker!.commandRequests!.observeInbox()).total_pending).toBe(1);
    expect(snapshot(commands.directory)).toEqual(before);
  });
});
