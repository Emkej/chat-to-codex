import { PassThrough, Writable } from 'node:stream';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startBroker, type Broker } from '../src/broker/server.js';
import { readInbox } from '../src/cli/inbox.js';
import { WatchFrameParser, watchInbox } from '../src/cli/watch.js';
import { isolateStateDir, makeTmpDir, write } from './helpers.js';

let broker: Broker | undefined;
afterEach(async () => { await broker?.close(); broker = undefined; vi.restoreAllMocks(); });
const enc = new TextEncoder();
const ready = 'data: {"schema_version":1,"event":"ready"}\n\n';
const changed = 'data: {"schema_version":1,"event":"changed"}\n\n';

function streamCapture() {
  const output = new PassThrough(), events: unknown[] = []; let pending = '';
  output.on('data', (chunk: Buffer) => {
    pending += chunk.toString('utf8');
    let index: number;
    while ((index = pending.indexOf('\n')) >= 0) { events.push(JSON.parse(pending.slice(0, index))); pending = pending.slice(index + 1); }
  });
  return { output, events };
}
async function fixture() {
  const state = isolateStateDir(), root = makeTmpDir('watch-target');
  write(root, 'file.txt', 'before\n');
  broker = await startBroker({ stateDir: state, port: 0, authStoreFile: path.join(state, 'auth.json') });
  const workspaceId = broker.registry.register({ root }).id;
  return { state, root, workspaceId };
}

describe('bounded authenticated inbox watch', () => {
  it('routes opted-in agent progress without a general change event', async () => {
    await fixture();
    const output = streamCapture(), abort = new AbortController();
    const done = watchInbox({ signal: abort.signal, output: output.output, progress: true }).then(() => undefined, e => e);
    try {
      await vi.waitFor(() => expect(output.events).toEqual([{ schema_version: 1, event: 'ready' }]));
      (broker!.agentRequests as any).options.onProgress();
      await vi.waitFor(() => expect(output.events).toEqual([{ schema_version: 1, event: 'ready' }, { schema_version: 1, event: 'progress' }]));
    } finally { abort.abort(); expect(await done).toBeUndefined(); output.output.destroy(); }
  });
  it('reports only the selected installation identity and rejects a mismatch', async () => {
    await fixture();
    const output = streamCapture(), abort = new AbortController();
    const done = watchInbox({signal:abort.signal, output:output.output, includeIdentity:true}).then(() => undefined, e => e);
    try { await vi.waitFor(() => expect(output.events).toEqual([{schema_version:1,event:'ready',installation_id:broker!.installation.installationId}])); }
    finally { abort.abort(); expect(await done).toBeUndefined(); output.output.destroy(); }
    await expect(watchInbox({expectedInstallation:'c2c_inst_0000000000000000000000'})).rejects.toMatchObject({code:'WATCH_UNAVAILABLE'});
  });
  it('subscribes before ready, emits metadata-only changes after patch and command mutations, and observes without writes', async () => {
    const { workspaceId } = await fixture(), output = streamCapture(), abort = new AbortController();
    const done = watchInbox({ signal: abort.signal, output: output.output }).then(() => undefined, e => e);
    try {
      await vi.waitFor(() => expect(output.events).toEqual([{ schema_version: 1, event: 'ready' }]));
      const patch = await broker!.writeRequests!.createManualRequest({ workspaceId, patch: '--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-before\n+after\n' });
      await vi.waitFor(() => expect(output.events).toHaveLength(2));
      const snapshot = await readInbox() as { requests: { request_id: string }[] };
      expect(snapshot.requests.some(r => r.request_id === patch.id)).toBe(true);
      await broker!.writeRequests!.rejectManualRequest(patch.id);
      const command = await broker!.commandRequests!.create({ workspaceId, argv: ['/usr/bin/true'], cwd: '.', reason: 'private-reason' });
      await broker!.commandRequests!.reject(command.id);
      await vi.waitFor(() => expect(output.events).toHaveLength(5));
      expect(output.events.slice(1)).toEqual(Array.from({ length: 4 }, () => ({ schema_version: 1, event: 'changed' })));
      expect(JSON.stringify(output.events)).not.toContain('private-reason');
      await readInbox();
      await expect(broker!.commandRequests!.create({ workspaceId, argv: [], cwd: '.', reason: 'bad' })).rejects.toThrow();
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(output.events).toHaveLength(5);
    } finally { abort.abort(); expect(await done).toBeUndefined(); output.output.destroy(); }
  });

  it('rejects unauthenticated and proxied SSE and closes the stream on broker shutdown', async () => {
    await fixture();
    const url = broker!.localBaseUrl() + '/admin/inbox-events';
    expect((await fetch(url)).status).toBe(404);
    expect((await fetch(url, { headers: { authorization: `Bearer ${broker!.adminToken}`, 'x-forwarded-for': '127.0.0.1' } })).status).toBe(404);
    const output = streamCapture(), done = watchInbox({ output: output.output }).then(() => undefined, e => e);
    await vi.waitFor(() => expect(output.events).toHaveLength(1));
    await broker!.close(); broker = undefined;
    expect(await done).toMatchObject({ code: 'WATCH_DISCONNECTED' });
    output.output.destroy();
  });

  it('notifies for applied patches and command execution transitions', async () => {
    const { workspaceId } = await fixture(), output = streamCapture(), abort = new AbortController();
    const done = watchInbox({ signal: abort.signal, output: output.output }).then(() => undefined, e => e);
    try {
      await vi.waitFor(() => expect(output.events).toHaveLength(1));
      const patch = await broker!.writeRequests!.createManualRequest({ workspaceId, patch: '--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-before\n+after\n' });
      await broker!.writeRequests!.approveManualRequest(patch.id);
      await vi.waitFor(() => expect(output.events.length).toBeGreaterThanOrEqual(3));
      const before = output.events.length;
      const command = await broker!.commandRequests!.create({ workspaceId, argv: ['/usr/bin/true'], cwd: '.', reason: 'test' });
      await broker!.commandRequests!.approve(command.id);
      await vi.waitFor(() => expect(broker!.commandRequests!.get(command.id).status).toBe('completed'));
      await vi.waitFor(() => expect(output.events.length).toBeGreaterThanOrEqual(before + 3));
      expect(output.events.every(event => JSON.stringify(event) === '{"schema_version":1,"event":"ready"}' ||
        JSON.stringify(event) === '{"schema_version":1,"event":"changed"}')).toBe(true);
    } finally { abort.abort(); expect(await done).toBeUndefined(); output.output.destroy(); }
  });

  it('delivers an invalidation while a snapshot is in flight so the owner can resnapshot', async () => {
    const { workspaceId } = await fixture(), output = streamCapture(), abort = new AbortController();
    const done = watchInbox({ signal: abort.signal, output: output.output }).then(() => undefined, e => e);
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { started = resolve; });
    const original = broker!.writeRequests!.observeInbox.bind(broker!.writeRequests!);
    const delayed = vi.spyOn(broker!.writeRequests!, 'observeInbox').mockImplementationOnce(async (...args) => {
      started(); await gate; return original(...args);
    });
    try {
      await vi.waitFor(() => expect(output.events).toHaveLength(1));
      let snapshotFinished = false;
      const snapshot = readInbox().then(value => { snapshotFinished = true; return value; });
      await entered;
      const command = await broker!.commandRequests!.create({ workspaceId, argv: ['/usr/bin/true'], cwd: '.', reason: 'test' });
      await vi.waitFor(() => expect(output.events).toHaveLength(2));
      expect(snapshotFinished).toBe(false);
      release(); await snapshot;
      const next = await readInbox() as { requests: { request_id: string }[] };
      expect(next.requests.some(item => item.request_id === command.id)).toBe(true);
    } finally { release(); delayed.mockRestore(); abort.abort(); expect(await done).toBeUndefined(); output.output.destroy(); }
  });

  it('exposes ready via the real CLI and exits on broker disconnect without restarting it', async () => {
    const { state } = await fixture();
    const child = spawn(process.execPath, ['--import', 'tsx', path.resolve('src/cli/index.ts'), 'watch', '--json'], {
      env: { ...process.env, C2C_STATE_DIR: state }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const exit = new Promise<number | null>(resolve => child.once('exit', resolve));
    try {
      await vi.waitFor(() => expect(stdout).toBe('{"schema_version":1,"event":"ready"}\n'), { timeout: 5000 });
      await broker!.close(); broker = undefined;
      expect(await exit).toBe(1);
      expect(stderr).toContain('WATCH_DISCONNECTED');
      expect(stdout).not.toContain('c2c_admin_');
    } finally { if (child.exitCode === null) child.kill('SIGTERM'); }
  }, 10000);

  it('includes the verified identity in the desktop CLI ready event', async () => {
    const {state} = await fixture();
    const expected = broker!.installation.installationId;
    const child = spawn(process.execPath, ['--import','tsx',path.resolve('src/cli/index.ts'),'watch','--include-identity','--json'], {
      env:{...process.env,C2C_STATE_DIR:state}, stdio:['ignore','pipe','pipe'],
    });
    let output = ''; child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    const exit = new Promise(resolve => child.once('exit', resolve));
    try {
      await vi.waitFor(() => expect(JSON.parse(output)).toEqual({schema_version:1,event:'ready',installation_id:expected}), {timeout:5000});
    } finally { if (child.exitCode === null) child.kill('SIGTERM'); await exit; }
  }, 10000);

  it('handles PID SIGTERM and process-group Ctrl-C without orphaning watch', async () => {
    const home = makeTmpDir('watch-c2ct-home'), state = path.join(home, 'profiles', 'test');
    fs.mkdirSync(state, { recursive: true });
    broker = await startBroker({ stateDir: state, port: 0, authStoreFile: path.join(state, 'auth.json') });
    const dev = makeTmpDir('watch-dev-wrapper');
    fs.mkdirSync(path.join(dev, 'bin'));
    for (const file of ['c2c.js', 'c2ct.js']) fs.copyFileSync(path.resolve('bin', file), path.join(dev, 'bin', file));
    fs.copyFileSync(path.resolve('package.json'), path.join(dev, 'package.json'));
    fs.symlinkSync(path.resolve('src'), path.join(dev, 'src'));
    fs.symlinkSync(path.resolve('node_modules'), path.join(dev, 'node_modules'));
    const descendants = (pid: number): number[] => {
      try {
        const text = fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim();
        const children = text ? text.split(/\s+/).map(Number) : [];
        return children.flatMap(id => [id, ...descendants(id)]);
      } catch { return []; }
    };
    for (const [entry, groupSignal] of [
      [path.resolve('bin/c2ct.js'), false], [path.resolve('bin/c2ct.js'), true],
      [path.join(dev, 'bin/c2ct.js'), false], [path.join(dev, 'bin/c2ct.js'), true],
    ] as const) {
      const child = spawn(process.execPath, [entry, 'watch', '--json'], {
        env: { ...process.env, C2C_HOME: home, C2C_STATE_DIR: path.join(home, 'wrong') },
        detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '', owned: number[] = [];
      child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
      const exit = new Promise<number | null>(resolve => child.once('exit', resolve));
      try {
        await vi.waitFor(() => expect(stdout).toContain('{"schema_version":1,"event":"ready"}'), { timeout: 8000 });
        owned = descendants(child.pid!);
        if (groupSignal) process.kill(-child.pid!, 'SIGINT');
        else child.kill('SIGTERM');
        expect(await exit).toBe(0);
        await vi.waitFor(() => expect(owned.filter(pid => fs.existsSync(`/proc/${pid}`))).toEqual([]), { timeout: 5000 });
        owned = [];
      } finally {
        if (child.exitCode === null) child.kill('SIGTERM');
        for (const pid of owned) try { process.kill(pid, 'SIGTERM'); } catch { /* already exited */ }
      }
    }
  }, 20000);

  it('rejects invalid, unsupported, excessive and partial event frames', () => {
    const p = new WatchFrameParser();
    expect(p.push(enc.encode(ready.slice(0, 12)))).toEqual([]);
    expect(p.push(enc.encode(ready.slice(12) + ': heartbeat\n\n' + changed))).toEqual([
      { schema_version: 1, event: 'ready' }, { schema_version: 1, event: 'changed' },
    ]);
    p.finish();
    for (const input of [changed, ': heartbeat\n\n', 'data: {"schema_version":2,"event":"ready"}\n\n',
      'data: {"schema_version":1,"event":"ready","token":"secret"}\n\n', ready + ready,
      'data: ' + 'x'.repeat(4097)]) {
      expect(() => new WatchFrameParser().push(enc.encode(input))).toThrow();
    }
    const partial = new WatchFrameParser(); partial.push(enc.encode(ready + 'data: {'));
    expect(() => partial.finish()).toThrow();
    const progress = 'data: {"schema_version":1,"event":"progress"}\n\n';
    expect(() => new WatchFrameParser().push(enc.encode(ready + progress))).toThrow();
    expect(new WatchFrameParser(true).push(enc.encode(ready + progress))).toEqual([
      { schema_version: 1, event: 'ready' }, { schema_version: 1, event: 'progress' },
    ]);
  });

  it('requires positive live-output negotiation before output events', () => {
    const output = 'data: {"schema_version":1,"event":"output"}\n\n';
    const negotiated = 'data: {"schema_version":1,"event":"ready","live_output":true}\n\n';
    expect(new WatchFrameParser(true, true).push(enc.encode(negotiated + output))).toEqual([
      { schema_version: 1, event: 'ready', live_output: true }, { schema_version: 1, event: 'output' },
    ]);
    expect(() => new WatchFrameParser(true, true).push(enc.encode(ready + output))).toThrow();
    expect(() => new WatchFrameParser(true).push(enc.encode(negotiated))).toThrow();
  });

  it('fails closed on stopped broker, malformed data, missing heartbeat and cancellation', async () => {
    const state = isolateStateDir();
    await expect(watchInbox()).rejects.toMatchObject({ code: 'WATCH_UNAVAILABLE' });
    expect((await import('node:fs')).existsSync(path.join(state, 'installation.json'))).toBe(false);
    await fixture();
    const realFetch = globalThis.fetch;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input).includes('/admin/info')) return realFetch(input, init);
      return new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode('data: {broken}\n\n')); c.close(); } }), { headers: { 'content-type': 'text/event-stream' } });
    });
    await expect(watchInbox()).rejects.toMatchObject({ code: 'WATCH_INVALID_STREAM' });
    spy.mockImplementation(async (input, init) => {
      if (String(input).includes('/admin/info')) return realFetch(input, init);
      return new Response(new ReadableStream({ start(c) {
        c.enqueue(enc.encode(ready));
        init!.signal!.addEventListener('abort', () => c.error(new Error('aborted')), { once: true });
      }, cancel() {} }), { headers: { 'content-type': 'text/event-stream' } });
    });
    const output = streamCapture();
    await expect(watchInbox({ output: output.output, idleTimeoutMs: 30 })).rejects.toMatchObject({ code: 'WATCH_TIMEOUT' });
    expect(output.events).toEqual([{ schema_version: 1, event: 'ready' }]);
    output.output.destroy();
    spy.mockImplementation(async (input, init) => {
      if (String(input).includes('/admin/info')) return realFetch(input, init);
      return new Response(new ReadableStream({ start(c) {
        c.enqueue(enc.encode(ready));
        const interval = setInterval(() => c.enqueue(enc.encode('x')), 10);
        init!.signal!.addEventListener('abort', () => { clearInterval(interval); c.error(new Error('aborted')); }, { once: true });
      } }), { headers: { 'content-type': 'text/event-stream' } });
    });
    const trickle = streamCapture();
    await expect(watchInbox({ output: trickle.output, idleTimeoutMs: 45 })).rejects.toMatchObject({ code: 'WATCH_TIMEOUT' });
    trickle.output.destroy();
    spy.mockImplementation(async (input, init) => {
      if (String(input).includes('/admin/info')) return realFetch(input, init);
      return new Promise<Response>((_resolve, reject) => {
        const signal = init!.signal!;
        if (signal.aborted) reject(new Error('aborted'));
        else signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    });
    await expect(watchInbox({ connectTimeoutMs: 30 })).rejects.toMatchObject({ code: 'WATCH_TIMEOUT' });
    const cancelled = new AbortController(); cancelled.abort();
    await expect(watchInbox({ signal: cancelled.signal })).resolves.toBeUndefined();
  });
  it('fails cleanly when the output consumer is closed', async () => {
    await fixture();
    const output = new Writable({ write(_chunk, _encoding, callback) { callback(new Error('closed')); } });
    await expect(watchInbox({ output })).rejects.toMatchObject({ code: 'WATCH_OUTPUT_FAILED' });
  });
  it('closes a stalled output so a delayed write error after the deadline is not unhandled', async () => {
    await fixture();
    const output = new Writable({
      write(_chunk, _encoding, callback) { setTimeout(() => callback(new Error('late EPIPE')), 5500); },
      destroy(_error, callback) { setTimeout(() => callback(new Error('late destroy error')), 200); },
    });
    await expect(watchInbox({ output })).rejects.toMatchObject({ code: 'WATCH_TIMEOUT' });
    expect(output.destroyed).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 750));
  }, 8000);
  it('keeps the error guard through an event-first failure and asynchronous destroy error', async () => {
    await fixture();
    let output: Writable;
    output = new Writable({
      write() { setTimeout(() => output.emit('error', new Error('first error')), 20); },
      destroy(_error, callback) { setTimeout(() => callback(new Error('destroy error')), 50); },
    });
    await expect(watchInbox({ output })).rejects.toMatchObject({ code: 'WATCH_OUTPUT_FAILED' });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(output.closed).toBe(true);
  });
  it('keeps the guard until close when destruction fails synchronously', async () => {
    await fixture();
    const output = new Writable({
      write(_chunk, _encoding, callback) { callback(new Error('write error')); },
      destroy(_error, callback) { callback(new Error('sync destroy error')); },
    });
    await expect(watchInbox({ output })).rejects.toMatchObject({ code: 'WATCH_OUTPUT_FAILED' });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(output.closed).toBe(true);
  });
});
