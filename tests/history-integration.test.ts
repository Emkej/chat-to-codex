import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Workspace } from '../src/workspace/manager.js';
import { WriteRequestStore } from '../src/write-requests/store.js';
import { WriteRequestService } from '../src/write-requests/service.js';
import { WriteReadBudget } from '../src/write-requests/read-budget.js';
import { CommandRequestStore } from '../src/command-requests/store.js';
import { CommandRequestService } from '../src/command-requests/service.js';
import { historyDetail, historyPage, HISTORY_RETENTION_MS } from '../src/inbox/history.js';
import { makeTmpDir, write } from './helpers.js';

describe('real store history', () => {
  it('reflects out-of-band changes after rebuilding the broker catalog', async () => {
    const root = makeTmpDir('history-single-writer-workspace'), state = makeTmpDir('history-single-writer-state'), workspace = new Workspace(root);
    const writes = new WriteRequestService({store:new WriteRequestStore(state),protectedRoots:[],resolveTarget:workspaceId => ({workspace,workspaceId})});
    const commands = new CommandRequestService({store:new CommandRequestStore(state),resolveTarget:workspaceId => ({workspace,workspaceId})});
    await writes.initialize(); await commands.initialize();
    const stamp = new Date().toISOString(), id = `wr_${'a'.repeat(24)}`, external = new WriteRequestStore(state), budget = new WriteReadBudget();
    try {
      external.create({id,kind:'patch',status:'rejected',workspaceId:'ws',approvalMode:'manual-local',files:[],preconditions:[],createdAt:stamp,resolvedAt:stamp});
      expect((await historyPage(writes,commands,{limit:10},budget,Date.now())).requests).toEqual([]);
      const rebuilt = new WriteRequestService({store:new WriteRequestStore(state),protectedRoots:[],resolveTarget:workspaceId => ({workspace,workspaceId})});
      await rebuilt.initialize();
      expect((await historyPage(rebuilt,commands,{limit:10},budget,Date.now())).requests.map(row => row.request_id)).toEqual([id]);
    } finally {budget.close(); await commands.close();}
  });
  it('keeps startup available when legacy metadata cannot be catalogued', async () => {
    const state = makeTmpDir('history-legacy-target'), store = new WriteRequestStore(state), stamp = new Date().toISOString();
    store.create({id:`wr_${'9'.repeat(24)}`,kind:'patch',status:'rejected',workspaceId:'',approvalMode:'manual-local',files:[],preconditions:[],createdAt:stamp,resolvedAt:stamp});
    const writes = new WriteRequestService({store,protectedRoots:[],resolveTarget:() => {throw new Error('unused');}});
    await expect(writes.initialize()).resolves.toBeUndefined();
    expect(writes.historyCatalog()).toBeUndefined();
  });
  it('does not return another workspace receipt when indexed target disagrees with the source', async () => {
    const root = makeTmpDir('history-index-target-workspace'), state = makeTmpDir('history-index-target'), workspace = new Workspace(root);
    const store = new WriteRequestStore(state), id = `wr_${'8'.repeat(24)}`, stamp = new Date().toISOString();
    store.create({id, kind: 'patch', status: 'rejected', workspaceId: 'other', approvalMode: 'manual-local', files: [], preconditions: [], createdAt: stamp, resolvedAt: stamp});
    const file = path.join(`${store.directory}-history-index-v1`, `${id}.json`), envelope = JSON.parse(fs.readFileSync(file, 'utf8'));
    envelope.payload.record.workspaceId = 'ws'; envelope.checksum = createHash('sha256').update(JSON.stringify(envelope.payload)).digest('hex');
    fs.writeFileSync(file, JSON.stringify(envelope));
    const writes = new WriteRequestService({store, protectedRoots: [], resolveTarget: workspaceId => ({workspace, workspaceId})});
    await expect(writes.listRequests({workspaceId: 'ws'})).rejects.toMatchObject({code: 'WRITE_RECEIPT_PERSIST_FAILED'});
  });
  it('rechecks the authoritative command before deleting an indexed cleanup candidate', async () => {
    const root = makeTmpDir('history-command-candidate-workspace'), state = makeTmpDir('history-command-candidate'), workspace = new Workspace(root);
    const store = new CommandRequestStore(state), id = `cr_${'7'.repeat(24)}`, now = Date.now();
    const stamp = new Date(now).toISOString(), future = new Date(now + 3600000).toISOString();
    store.create({id, kind: 'command', status: 'pending', workspaceId: 'ws', argv: ['cmd'], cwd: '.', reason: 'test', createdAt: stamp, expiresAt: future});
    const commands = new CommandRequestService({store, resolveTarget: workspaceId => ({workspace, workspaceId})});
    await commands.initialize();
    try {
      const file = path.join(`${store.directory}-history-index-v1`, `${id}.json`), envelope = JSON.parse(fs.readFileSync(file, 'utf8'));
      envelope.payload.record.status = 'rejected'; envelope.payload.record.resolvedAt = new Date(now - 31 * 86400000).toISOString();
      envelope.checksum = createHash('sha256').update(JSON.stringify(envelope.payload)).digest('hex');
      fs.writeFileSync(file, JSON.stringify(envelope));
      await commands.create({workspaceId: 'ws', argv: ['cmd'], reason: 'test'});
      expect(store.get(id)?.status).toBe('pending');
    } finally {await commands.close();}
  });
  it('never approves an expired source even if a checksummed index claims it is fresh', async () => {
    const root = makeTmpDir('history-index-ttl-workspace'), state = makeTmpDir('history-index-ttl'), workspace = new Workspace(root);
    const store = new WriteRequestStore(state), id = `wr_${'6'.repeat(24)}`, old = new Date(Date.now() - 2 * 3600000).toISOString();
    store.create({id, kind: 'patch', status: 'pending', workspaceId: 'ws', approvalMode: 'manual-local', files: [], preconditions: [], patch: 'original', createdAt: old, expiresAt: old});
    const file = path.join(`${store.directory}-history-index-v1`, `${id}.json`), envelope = JSON.parse(fs.readFileSync(file, 'utf8'));
    envelope.payload.record.expiresAt = new Date(Date.now() + 3600000).toISOString();
    envelope.checksum = createHash('sha256').update(JSON.stringify(envelope.payload)).digest('hex');
    fs.writeFileSync(file, JSON.stringify(envelope));
    const writes = new WriteRequestService({store, protectedRoots: [], resolveTarget: workspaceId => ({workspace, workspaceId})});
    await expect(writes.approveManualRequest(id)).rejects.toMatchObject({code: 'WRITE_REQUEST_EXPIRED'});
  });
  it('uses persisted metadata after restart and reads the source when an index is corrupt', async () => {
    const root = makeTmpDir('history-index-workspace'), state = makeTmpDir('history-index-state'), workspace = new Workspace(root);
    const store = new WriteRequestStore(state), id = `wr_${'b'.repeat(24)}`, stamp = new Date().toISOString();
    store.create({id, kind: 'patch', status: 'rejected', workspaceId: 'ws', approvalMode: 'manual-local', files: [], preconditions: [], patch: 'large body', createdAt: stamp, resolvedAt: stamp});
    const commands = new CommandRequestService({store: new CommandRequestStore(state), resolveTarget: workspaceId => ({workspace, workspaceId})});
    await commands.initialize(); const budget = new WriteReadBudget();
    const makeWrites = () => new WriteRequestService({store, protectedRoots: [], resolveTarget: workspaceId => ({workspace, workspaceId})});
    const sourceRead = vi.spyOn(store, 'getObserved');
    const indexFile = path.join(`${store.directory}-history-index-v1`, `${id}.json`);
    try {
      expect((fs.statSync(indexFile).mode & 0o777)).toBe(0o600);
      expect(fs.readFileSync(indexFile, 'utf8')).not.toContain('large body');
      expect((await historyPage(makeWrites(), commands, {limit: 10}, budget, Date.now())).requests[0].status).toBe('rejected');
      expect(sourceRead).not.toHaveBeenCalled();
      fs.writeFileSync(indexFile, '{broken');
      expect((await historyPage(makeWrites(), commands, {limit: 10}, budget, Date.now())).requests[0].status).toBe('rejected');
      expect(sourceRead).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(indexFile, 'utf8')).toBe('{broken');
      await makeWrites().initialize();
      sourceRead.mockClear();
      expect((await historyPage(makeWrites(), commands, {limit: 10}, budget, Date.now())).requests[0].status).toBe('rejected');
      expect(sourceRead).not.toHaveBeenCalled();
      const envelope = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
      envelope.payload.record.worktreeId = '';
      envelope.checksum = createHash('sha256').update(JSON.stringify(envelope.payload)).digest('hex');
      fs.writeFileSync(indexFile, JSON.stringify(envelope));
      expect((await historyPage(makeWrites(), commands, {limit: 10}, budget, Date.now())).requests[0].status).toBe('rejected');
      expect(sourceRead).toHaveBeenCalledTimes(1);
    } finally {budget.close(); await commands.close();}
  });
  it('does not bind an old record to a concurrent replacement and sweeps orphan metadata', async () => {
    const root = makeTmpDir('history-index-race-workspace'), state = makeTmpDir('history-index-race-state'), workspace = new Workspace(root);
    const store = new WriteRequestStore(state), id = `wr_${'d'.repeat(24)}`, stamp = new Date().toISOString();
    store.create({id, kind: 'patch', status: 'rejected', workspaceId: 'ws', approvalMode: 'manual-local', files: [], preconditions: [], patch: 'original', createdAt: stamp, resolvedAt: stamp});
    const sourceFile = path.join(store.directory, `${id}.json`), indexFile = path.join(`${store.directory}-history-index-v1`, `${id}.json`);
    const fixedTime = Math.floor(Date.now() / 1000) - 10; fs.utimesSync(sourceFile, fixedTime, fixedTime);
    const original = store.getObserved.bind(store); let replaced = false;
    const spy = vi.spyOn(store, 'getObserved').mockImplementation(async (key, control) => {
      const record = await original(key, control);
      if (!replaced && record) {
        replaced = true;
        const text = fs.readFileSync(sourceFile, 'utf8');
        fs.writeFileSync(sourceFile, text.replace('"workspaceId": "ws"', '"workspaceId": "zz"'));
        fs.utimesSync(sourceFile, fixedTime, fixedTime);
      }
      return record;
    });
    const makeWrites = () => new WriteRequestService({store, protectedRoots: [], resolveTarget: workspaceId => ({workspace, workspaceId})});
    const commands = new CommandRequestService({store: new CommandRequestStore(state), resolveTarget: workspaceId => ({workspace, workspaceId})});
    await commands.initialize(); const budget = new WriteReadBudget();
    try {
      await makeWrites().initialize(); spy.mockRestore();
      expect((await historyPage(makeWrites(), commands, {limit: 10}, budget, Date.now())).requests[0].workspace_id).toBe('zz');
      fs.unlinkSync(sourceFile); expect(fs.existsSync(indexFile)).toBe(true);
      await makeWrites().initialize(); expect(fs.existsSync(indexFile)).toBe(false);
    } finally {spy.mockRestore(); budget.close(); await commands.close();}
  });
  it('does not index stale metadata when a source changes after publication', async () => {
    const root = makeTmpDir('history-index-write-race-workspace'), state = makeTmpDir('history-index-write-race'), workspace = new Workspace(root);
    const id = `wr_${'3'.repeat(24)}`, stamp = new Date().toISOString(); let changed = false;
    const store = new WriteRequestStore(state, () => {
      if (changed) return;
      changed = true;
      const file = path.join(store.directory, `${id}.json`), stat = fs.statSync(file), text = fs.readFileSync(file, 'utf8');
      fs.writeFileSync(file, text.replace('"workspaceId": "ws"', '"workspaceId": "zz"'));
      fs.utimesSync(file, stat.atime, stat.mtime);
    });
    store.create({id, kind: 'patch', status: 'rejected', workspaceId: 'ws', approvalMode: 'manual-local', files: [], preconditions: [], createdAt: stamp, resolvedAt: stamp});
    const writes = new WriteRequestService({store, protectedRoots: [], resolveTarget: workspaceId => ({workspace, workspaceId})});
    const commands = new CommandRequestService({store: new CommandRequestStore(state), resolveTarget: workspaceId => ({workspace, workspaceId})});
    await commands.initialize(); const budget = new WriteReadBudget();
    try { expect((await historyPage(writes, commands, {limit: 10}, budget, Date.now())).requests[0].workspace_id).toBe('zz'); }
    finally {budget.close(); await commands.close();}
  });
  it('does not follow a substituted index symlink when removing an authoritative record', async () => {
    const state = makeTmpDir('history-index-symlink'), store = new WriteRequestStore(state), id = `wr_${'e'.repeat(24)}`, stamp = new Date().toISOString();
    store.create({id, kind: 'patch', status: 'rejected', workspaceId: 'ws', approvalMode: 'manual-local', files: [], preconditions: [], createdAt: stamp, resolvedAt: stamp});
    const indexDir = `${store.directory}-history-index-v1`;
    fs.rmSync(indexDir, {recursive: true}); fs.symlinkSync(store.directory, indexDir);
    const revision = store.revision;
    expect(store.remove(id)).toBe(true); expect(store.revision).toBe(revision + 1); expect(store.get(id)).toBeNull();
  });
  it('anchors index publication if its directory is replaced after opening', () => {
    const state = makeTmpDir('history-index-publish'), store = new WriteRequestStore(state), id = `wr_${'f'.repeat(24)}`, stamp = new Date().toISOString();
    const indexDir = `${store.directory}-history-index-v1`, moved = `${indexDir}-moved`;
    const original = fs.fchmodSync; let swapped = false;
    const spy = vi.spyOn(fs, 'fchmodSync').mockImplementation((fd, mode) => {
      if (!swapped && fs.fstatSync(fd).isDirectory()) {
        swapped = true; fs.renameSync(indexDir, moved); fs.symlinkSync(store.directory, indexDir);
      }
      return original(fd, mode);
    });
    try {
      store.create({id, kind: 'patch', status: 'rejected', workspaceId: 'ws', approvalMode: 'manual-local', files: [], preconditions: [], createdAt: stamp, resolvedAt: stamp});
      expect(swapped).toBe(true); expect(store.get(id)?.status).toBe('rejected');
      expect(fs.existsSync(path.join(moved, `${id}.json`))).toBe(true);
    } finally {spy.mockRestore();}
  });
  it('keeps a published source write successful when index identity cannot be read', () => {
    const state = makeTmpDir('history-index-stat-failure'), store = new WriteRequestStore(state), id = `wr_${'4'.repeat(24)}`, stamp = new Date().toISOString();
    const spy = vi.spyOn(fs, 'fstatSync').mockImplementation(() => { throw new Error('stat unavailable'); });
    try { expect(() => store.create({id, kind: 'patch', status: 'rejected', workspaceId: 'ws', approvalMode: 'manual-local', files: [], preconditions: [], createdAt: stamp, resolvedAt: stamp})).not.toThrow(); }
    finally {spy.mockRestore();}
    expect(store.get(id)?.status).toBe('rejected'); expect(store.revision).toBe(1);
  });
  it('keeps a published source write successful when closing the index directory reports an error', () => {
    const state = makeTmpDir('history-index-close-failure'), store = new WriteRequestStore(state), id = `wr_${'5'.repeat(24)}`, stamp = new Date().toISOString();
    const original = fs.closeSync;
    const spy = vi.spyOn(fs, 'closeSync').mockImplementation(fd => {
      const isDirectory = fs.fstatSync(fd).isDirectory(); original(fd);
      if (isDirectory) throw new Error('index close unavailable');
    });
    try { expect(() => store.create({id, kind: 'patch', status: 'rejected', workspaceId: 'ws', approvalMode: 'manual-local', files: [], preconditions: [], createdAt: stamp, resolvedAt: stamp})).not.toThrow(); }
    finally {spy.mockRestore();}
    expect(store.get(id)?.status).toBe('rejected'); expect(store.revision).toBe(1);
  });
  it('defers aged source deletion when index cleanup is inaccessible', async () => {
    const root = makeTmpDir('history-index-permission-workspace'), state = makeTmpDir('history-index-permission'), workspace = new Workspace(root);
    const store = new WriteRequestStore(state), id = `wr_${'1'.repeat(24)}`, stamp = new Date(Date.now() - 31 * 86400000).toISOString();
    store.create({id, kind: 'patch', status: 'rejected', workspaceId: 'ws', approvalMode: 'manual-local', files: [], preconditions: [], createdAt: stamp, resolvedAt: stamp});
    const indexDir = `${store.directory}-history-index-v1`, original = fs.openSync;
    const spy = vi.spyOn(fs, 'openSync').mockImplementation(((file: fs.PathLike, flags: string | number, mode?: fs.Mode) => {
      if (file === indexDir && typeof flags === 'number' && (flags & fs.constants.O_DIRECTORY)) throw Object.assign(new Error('denied'), {code: 'EACCES'});
      return original(file, flags, mode);
    }) as typeof fs.openSync);
    const writes = new WriteRequestService({store, protectedRoots: [], resolveTarget: workspaceId => ({workspace, workspaceId})});
    try { await writes.initialize(); expect(store.get(id)).not.toBeNull(); }
    finally {spy.mockRestore();}
    await writes.initialize(); expect(store.get(id)).toBeNull();
  });
  it('expires an aged pending patch if index cleanup is inaccessible', async () => {
    const root = makeTmpDir('history-index-expired-workspace'), state = makeTmpDir('history-index-expired'), workspace = new Workspace(root);
    const store = new WriteRequestStore(state), id = `wr_${'2'.repeat(24)}`, stamp = new Date(Date.now() - 32 * 86400000).toISOString();
    write(root, 'file.txt', 'before\n');
    store.create({id, kind: 'patch', status: 'pending', workspaceId: 'ws', approvalMode: 'manual-local', files: [], preconditions: [], patch: '--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-before\n+after\n', createdAt: stamp, expiresAt: stamp});
    const indexDir = `${store.directory}-history-index-v1`, original = fs.openSync;
    const spy = vi.spyOn(fs, 'openSync').mockImplementation(((file: fs.PathLike, flags: string | number, mode?: fs.Mode) => {
      if (file === indexDir && typeof flags === 'number' && (flags & fs.constants.O_DIRECTORY)) throw Object.assign(new Error('denied'), {code: 'EACCES'});
      return original(file, flags, mode);
    }) as typeof fs.openSync);
    const writes = new WriteRequestService({store, protectedRoots: [], resolveTarget: workspaceId => ({workspace, workspaceId})});
    try {
      await expect(writes.approveManualRequest(id)).rejects.toMatchObject({code: 'WRITE_REQUEST_EXPIRED'});
      expect(store.get(id)).toMatchObject({status: 'expired'}); expect(store.get(id)).not.toHaveProperty('patch');
      expect(fs.readFileSync(path.join(root, 'file.txt'), 'utf8')).toBe('before\n');
    } finally {spy.mockRestore();}
  });
  it('persists bounded command metadata and invalidates after an update', async () => {
    const root = makeTmpDir('command-index-workspace'), state = makeTmpDir('command-index-state'), workspace = new Workspace(root);
    const store = new CommandRequestStore(state), id = `cr_${'c'.repeat(24)}`, stamp = new Date().toISOString();
    const record = {id, kind: 'command' as const, status: 'completed' as const, workspaceId: 'ws', argv: ['cmd', 'private argument'], cwd: '.', reason: 'test', createdAt: stamp, expiresAt: stamp, startedAt: stamp, resolvedAt: stamp,
      result: {exitCode: 0, signal: null, stdout: 'private stdout', stderr: '', stdoutTruncated: false, stderrTruncated: false, outputIncomplete: false}};
    store.create(record);
    const writes = new WriteRequestService({store: new WriteRequestStore(state), protectedRoots: [], resolveTarget: workspaceId => ({workspace, workspaceId})});
    const commands = new CommandRequestService({store, resolveTarget: workspaceId => ({workspace, workspaceId})});
    await commands.initialize(); const budget = new WriteReadBudget(), sourceRead = vi.spyOn(store, 'getObserved');
    try {
      const index = fs.readFileSync(path.join(`${store.directory}-history-index-v1`, `${id}.json`), 'utf8');
      expect(index).not.toContain('private stdout'); expect(index).not.toContain('private argument');
      sourceRead.mockClear();
      expect((await historyPage(writes, commands, {limit: 10}, budget, Date.now())).requests[0].exit_code).toBe(0);
      expect(sourceRead).not.toHaveBeenCalled();
      store.update({...record, result: {...record.result, exitCode: 3}}); sourceRead.mockClear();
      expect((await historyPage(writes, commands, {limit: 10}, budget, Date.now())).requests[0].exit_code).toBe(3);
      expect(sourceRead).not.toHaveBeenCalled();
    } finally {budget.close(); await commands.close();}
  });
  it('invalidates cached metadata when an existing record is rewritten in place', async () => {
    const root = makeTmpDir('history-cache-workspace'), state = makeTmpDir('history-cache-state'), workspace = new Workspace(root);
    const store = new WriteRequestStore(state), id = `wr_${'a'.repeat(24)}`, stamp = new Date().toISOString();
    store.create({id, kind: 'patch', status: 'rejected', workspaceId: 'ws', approvalMode: 'manual-local', files: [], preconditions: [], patch: 'diff', createdAt: stamp, resolvedAt: stamp});
    const writes = new WriteRequestService({store, protectedRoots: [], resolveTarget: workspaceId => ({workspace, workspaceId})});
    const commands = new CommandRequestService({store: new CommandRequestStore(state), resolveTarget: workspaceId => ({workspace, workspaceId})});
    await commands.initialize(); const budget = new WriteReadBudget();
    try {
      expect((await historyPage(writes, commands, {limit: 10}, budget, Date.now())).requests[0].status).toBe('rejected');
      const file = path.join(store.directory, `${id}.json`), record = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify({...record, status: 'stale'}));
      expect((await historyPage(writes, commands, {limit: 10}, budget, Date.now())).requests[0].status).toBe('stale');
    } finally {budget.close(); await commands.close();}
  });
  it('scans near-cap records without retaining bodies in the page and respects cancellation', async () => {
    const root = makeTmpDir('history-large'), state = makeTmpDir('history-large-state'), workspace = new Workspace(root);
    const patchStore = new WriteRequestStore(state), commandStore = new CommandRequestStore(state);
    const writes = new WriteRequestService({ store: patchStore, protectedRoots: [], resolveTarget: workspaceId => ({ workspace, workspaceId }) });
    const commands = new CommandRequestService({ store: commandStore, resolveTarget: workspaceId => ({ workspace, workspaceId }) });
    await commands.initialize();
    const now = Date.now(), stamp = new Date(now - 1000).toISOString();
    for (let i = 0; i < 20; i++) {
      patchStore.create({ id: `wr_${i.toString(16).padStart(24, '0')}`, kind: 'patch', status: 'rejected', workspaceId: 'ws', approvalMode: 'manual-local', files: [], preconditions: [], patch: 'p'.repeat(1024 * 1024), createdAt: stamp, resolvedAt: stamp });
      commandStore.create({ id: `cr_${i.toString(16).padStart(24, '0')}`, kind: 'command', status: 'completed', workspaceId: 'ws', argv: ['cmd'], cwd: '.', reason: 'test', createdAt: stamp, expiresAt: stamp, startedAt: stamp, resolvedAt: stamp,
        result: { exitCode: 0, signal: null, stdout: 'o'.repeat(256 * 1024), stderr: 'e'.repeat(256 * 1024), stdoutTruncated: true, stderrTruncated: true, outputIncomplete: false } });
    }
    const budget = new WriteReadBudget();
    try {
      const page = await historyPage(writes, commands, { limit: 10 }, budget, now);
      expect(page.requests).toHaveLength(10); expect(page.has_more).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(10000);
      const cancelled = new AbortController(); cancelled.abort();
      const cancelledBudget = new WriteReadBudget(cancelled.signal);
      try { await expect(historyPage(writes, commands, { limit: 10 }, cancelledBudget, now)).rejects.toThrow(); }
      finally { cancelledBudget.close(); }
    } finally { budget.close(); await commands.close(); }
  });
  it('allows approval during an intentionally delayed scan and fails the raced page closed', async () => {
    const root = makeTmpDir('history-workspace'), state = makeTmpDir('history-state');
    write(root, 'file.txt', 'before\n');
    const store = new WriteRequestStore(state), workspace = new Workspace(root);
    const writes = new WriteRequestService({ store, protectedRoots: [], resolveTarget: workspaceId => ({ workspace, workspaceId }) });
    const commands = new CommandRequestService({ store: new CommandRequestStore(state), resolveTarget: workspaceId => ({ workspace, workspaceId }) });
    await commands.initialize();
    const pending = await writes.createManualRequest({ workspaceId: 'ws', patch: '--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-before\n+after\n' });
    let release!: () => void, started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const pause = new Promise<void>(resolve => { release = resolve; });
    const original = store.visitHistory.bind(store);
    vi.spyOn(store, 'visitHistory').mockImplementation(async (budget, visit) => { started(); await pause; return original(budget, visit); });
    const budget = new WriteReadBudget();
    try {
      const scan = historyPage(writes, commands, { limit: 10 }, budget, Date.now());
      await ready;
      expect((await writes.approveManualRequest(pending.id)).status).toBe('applied');
      release();
      await expect(scan).rejects.toThrow('History changed');
    } finally { release(); budget.close(); await commands.close(); }
  });
  it('keeps public result unavailable after one hour while local detail retains output through day 30', async () => {
    let now = Date.now(); const root = makeTmpDir('history-command'), state = makeTmpDir('history-command-state');
    const workspace = new Workspace(root), writes = new WriteRequestService({ store: new WriteRequestStore(state), protectedRoots: [], resolveTarget: workspaceId => ({ workspace, workspaceId }) });
    const commands = new CommandRequestService({ store: new CommandRequestStore(state), now: () => now, resolveTarget: workspaceId => ({ workspace, workspaceId }) });
    await commands.initialize();
    const request = await commands.create({ workspaceId: 'ws', argv: [process.execPath, '-e', "process.stdout.write('retained')"], reason: 'test' });
    await commands.approve(request.id);
    await vi.waitFor(() => expect(commands.get(request.id).status).toBe('completed'));
    const resolved = Date.parse(commands.get(request.id).resolvedAt!);
    now = resolved + 60 * 60 * 1000;
    expect(() => commands.get(request.id)).toThrow(expect.objectContaining({ code: 'COMMAND_RESULT_UNAVAILABLE' }));
    const budget = new WriteReadBudget();
    try {
      expect(await historyDetail(writes, commands, 'command', request.id, true, budget, now)).toMatchObject({ stdout: 'retained' });
      await expect(historyDetail(writes, commands, 'command', request.id, true, budget, resolved + HISTORY_RETENTION_MS)).rejects.toThrow();
    } finally { budget.close(); await commands.close(); }
  });
});
