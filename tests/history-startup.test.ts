import path from 'node:path';
import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { startBroker } from '../src/broker/server.js';
import { WriteRequestStore, terminalRecord } from '../src/write-requests/store.js';
import { CommandRequestStore } from '../src/command-requests/store.js';
import { CommandRequestService } from '../src/command-requests/service.js';
import { WriteRequestService } from '../src/write-requests/service.js';
import { makeTmpDir, cleanup } from './helpers.js';

describe('patch history startup cleanup', () => {
  it('initializes command history without materializing the whole store', async () => {
    const state = makeTmpDir('command-startup-large'), store = new CommandRequestStore(state);
    const stamp = new Date().toISOString();
    store.create({id: `cr_${'a'.repeat(24)}`, kind: 'command', status: 'completed', workspaceId: 'ws', argv: ['cmd'], cwd: '.', reason: 'test', createdAt: stamp, expiresAt: stamp, startedAt: stamp, resolvedAt: stamp,
      result: {exitCode: 0, signal: null, stdout: 'x'.repeat(256 * 1024), stderr: '', stdoutTruncated: false, stderrTruncated: false, outputIncomplete: false}});
    const list = vi.spyOn(store, 'list').mockImplementation(() => { throw Error('Whole-store materialization is forbidden'); });
    const bodyRead = vi.spyOn(store, 'getObserved'), rename = vi.spyOn(fs, 'renameSync');
    const service = new CommandRequestService({store, resolveTarget: () => { throw Error('unused'); }});
    try { await service.initialize(); expect(list).not.toHaveBeenCalled(); expect(bodyRead).toHaveBeenCalledTimes(1); expect(rename).not.toHaveBeenCalled(); }
    finally { rename.mockRestore(); await service.close(); cleanup(state); }
  });
  it('uses the index for maintenance and reads only selected complete receipts', async () => {
    const state = makeTmpDir('history-indexed-maintenance'), store = new WriteRequestStore(state), stamp = new Date().toISOString();
    for (let n = 0; n < 20; n++) store.create({id: `wr_${n.toString(16).padStart(24, '0')}`, kind: 'patch', status: 'rejected', workspaceId: 'ws', approvalMode: 'manual-local', files: [], preconditions: [], patch: 'x'.repeat(1024 * 1024), createdAt: stamp, resolvedAt: stamp});
    const service = new WriteRequestService({store, protectedRoots: [], resolveTarget: () => {throw Error('unused');}});
    const read = vi.spyOn(store, 'getObserved');
    try {
      await service.initialize(); expect(read).not.toHaveBeenCalled();
      const receipts = await service.listRequests({limit: 2});
      expect(receipts).toHaveLength(2); expect(receipts[0]).toHaveProperty('preconditions');
      expect(read).toHaveBeenCalledTimes(2);
      const indexDir = `${store.directory}-history-index-v1`, indexFile = path.join(indexDir, `wr_${'0'.repeat(24)}.json`);
      fs.chmodSync(indexFile, 0o644); read.mockClear(); await service.initialize();
      expect(read).toHaveBeenCalledTimes(1); expect(fs.statSync(indexFile).mode & 0o777).toBe(0o600);
    } finally { cleanup(state); }
  });
  it('does not materialize near-cap patch bodies when starting or listing receipts', async () => {
    const state = makeTmpDir('history-startup-large'), store = new WriteRequestStore(state), now = new Date().toISOString();
    for (let n = 0; n < 40; n++) store.create({id: `wr_${n.toString(16).padStart(24, '0')}`, kind: 'patch', status: 'rejected', workspaceId: 'ws', approvalMode: 'manual-local', files: [], preconditions: [], patch: 'x'.repeat(1024 * 1024), createdAt: now, resolvedAt: now});
    const list = vi.spyOn(WriteRequestStore.prototype, 'list').mockImplementation(() => { throw Error('Whole-store materialization is forbidden'); });
    let broker: Awaited<ReturnType<typeof startBroker>> | undefined;
    try {
      broker = await startBroker({stateDir: state, port: 0, persistRuntime: false, authStoreFile: path.join(state, 'auth.json')});
      const page = await broker.writeRequests!.listRequests({limit: 10});
      expect(page).toHaveLength(10); expect(page.every(record => !('patch' in record))).toBe(true);
      expect(list).not.toHaveBeenCalled();
    } finally { list.mockRestore(); await broker?.close(); cleanup(state); }
  });
  it('prunes aged terminal and projected-expired records while preserving eligible expiry and its original time', async () => {
    const state = makeTmpDir('history-startup'), store = new WriteRequestStore(state), now = Date.now();
    const iso = (offset: number) => new Date(now + offset).toISOString();
    const id = (n: number) => `wr_${n.toString(16).padStart(24, '0')}`;
    const pending = (n: number, expiresAt: string) => ({id: id(n), kind: 'patch' as const, status: 'pending' as const, workspaceId: 'ws', approvalMode: 'manual-local' as const, files: [], preconditions: [], patch: 'original', createdAt: iso(-40 * 86400000), expiresAt});
    const recentExpiry = iso(-3600000);
    store.create(pending(1, iso(-31 * 86400000)));
    store.create(pending(2, recentExpiry));
    store.create(terminalRecord(pending(3, iso(3600000)), 'rejected', iso(-31 * 86400000)));
    store.create(terminalRecord(pending(4, iso(3600000)), 'rejected', iso(-29 * 86400000)));
    const broker = await startBroker({stateDir: state, port: 0, persistRuntime: false, authStoreFile: path.join(state, 'auth.json')});
    try {
      expect(store.get(id(1))).toBeNull(); expect(store.get(id(3))).toBeNull();
      expect(store.get(id(2))).toMatchObject({status: 'expired', resolvedAt: recentExpiry, patch: 'original'});
      expect(store.get(id(4))).toMatchObject({status: 'rejected', patch: 'original'});
    } finally { await broker.close(); cleanup(state); }
  });
});
