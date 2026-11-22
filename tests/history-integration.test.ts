import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { Workspace } from '../src/workspace/manager.js';
import { WriteRequestStore } from '../src/write-requests/store.js';
import { WriteRequestService } from '../src/write-requests/service.js';
import { WriteReadBudget } from '../src/write-requests/read-budget.js';
import { CommandRequestStore } from '../src/command-requests/store.js';
import { CommandRequestService } from '../src/command-requests/service.js';
import { historyDetail, historyPage, HISTORY_RETENTION_MS } from '../src/inbox/history.js';
import { makeTmpDir, write } from './helpers.js';

describe('real store history', () => {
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
    const original = store.visitObserved.bind(store);
    vi.spyOn(store, 'visitObserved').mockImplementation(async (budget, visit) => { started(); await pause; return original(budget, visit); });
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
