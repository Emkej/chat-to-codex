import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { WriteRequestStore } from '../src/write-requests/store.js';
import { WriteRequestService } from '../src/write-requests/service.js';
import { CommandRequestStore } from '../src/command-requests/store.js';
import { CommandRequestService } from '../src/command-requests/service.js';
import { makeTmpDir } from './helpers.js';

describe('indexed inbox observations', () => {
  it('yields and honors cancellation even when all cached pending entries are expired', async () => {
    const state = makeTmpDir('inbox-catalog-cancel'), store = new CommandRequestStore(state);
    const service = new CommandRequestService({store,resolveTarget:()=>{throw new Error('unused');}});
    await service.initialize();
    const stamp = new Date(Date.now() - 3600000).toISOString();
    try {
      for (let i=0;i<600;i++) store.create({id:`cr_${i.toString(16).padStart(24,'0')}`,kind:'command',status:'pending',workspaceId:'ws',argv:['echo'],cwd:'.',reason:'test',createdAt:stamp,expiresAt:stamp});
      const controller = new AbortController();
      const observed = service.observeInbox({signal:controller.signal});
      setImmediate(() => controller.abort());
      await expect(observed).rejects.toMatchObject({code:'WRITE_READ_UNAVAILABLE'});
    } finally {await service.close();}
  });
  it('uses the broker catalog for counts and maintenance while rechecking selected sources', async () => {
    const state = makeTmpDir('inbox-catalog'), store = new WriteRequestStore(state);
    const stamp = new Date().toISOString(), expiresAt = new Date(Date.now() + 3600000).toISOString();
    const service = new WriteRequestService({store,protectedRoots:[],resolveTarget:()=>{throw new Error('unused');}});
    await service.initialize();
    for (let i=0;i<110;i++) store.create({id:`wr_${i.toString(16).padStart(24,'0')}`,kind:'patch',status:'pending',workspaceId:'ws',approvalMode:'manual-local',files:[],preconditions:[],patch:'body',createdAt:stamp,expiresAt});
    const scan = vi.spyOn(store,'visitObserved'), indexed = vi.spyOn(store,'visitHistory'), read = vi.spyOn(store,'getObserved');
    const counts = await service.observePending();
    expect(counts.counts.ws).toBe(110); expect(read).not.toHaveBeenCalled();
    const page = await service.observePending('ws', 2);
    expect(page.requests).toHaveLength(2); expect(page.overflow).toBe(true); expect(read).toHaveBeenCalledTimes(2);
    expect((await service.observeInbox()).total_pending).toBe(110);
    expect(scan).not.toHaveBeenCalled(); expect(indexed).not.toHaveBeenCalled();
  });
  it('reads selected patch sources, falls back for invalid indexes and detects changes', async () => {
    const state = makeTmpDir('inbox-indexed-patch'), store = new WriteRequestStore(state);
    const id = `wr_${'a'.repeat(24)}`, stamp = new Date().toISOString(), expiresAt = new Date(Date.now() + 3600000).toISOString();
    store.create({id, kind:'patch', status:'pending', workspaceId:'ws', approvalMode:'manual-local', files:[{path:'a.txt',operation:'create',additions:1,deletions:0,resultSha256:'a'.repeat(64)}], preconditions:[],patch:'body',createdAt:stamp,expiresAt});
    const service = new WriteRequestService({store, protectedRoots:[], resolveTarget:() => {throw new Error('unused');}});
    const original = store.getObserved.bind(store), read = vi.spyOn(store, 'getObserved');
    const page = await service.observeInbox({includeFiles:true});
    expect(page.requests[0].summary).toEqual({file_count:1,files:[{path:'a.txt',additions:1,deletions:0}]});
    expect(read).toHaveBeenCalledTimes(1);
    fs.writeFileSync(path.join(`${store.directory}-history-index-v1`, `${id}.json`), '{broken');
    read.mockClear();
    expect((await service.observeInbox()).total_pending).toBe(1);
    expect(read).toHaveBeenCalledTimes(2);
    // Restore a valid index, then simulate a changed selected source after metadata selection.
    store.update(store.get(id)!);
    read.mockImplementation(async (key, budget) => { const record = await original(key, budget); return record && {...record, workspaceId:'changed'}; });
    await expect(service.observeInbox()).rejects.toMatchObject({code:'WRITE_RECEIPT_PERSIST_FAILED'});
  });

  it('rechecks selected command metadata against the source', async () => {
    const state = makeTmpDir('inbox-indexed-command'), store = new CommandRequestStore(state);
    const id = `cr_${'b'.repeat(24)}`, stamp = new Date().toISOString(), expiresAt = new Date(Date.now() + 3600000).toISOString();
    store.create({id,kind:'command',status:'pending',workspaceId:'ws',argv:['echo'],cwd:'.',reason:'test',createdAt:stamp,expiresAt});
    const service = new CommandRequestService({store, resolveTarget:() => {throw new Error('unused');}});
    await service.initialize();
    try {
      const original = store.getObserved.bind(store), read = vi.spyOn(store, 'getObserved');
      expect((await service.observeInbox()).total_pending).toBe(1);
      expect(read).toHaveBeenCalledTimes(1);
      read.mockImplementation(async (key, signal, check) => { const record = await original(key, signal, check); return record && {...record,workspaceId:'changed'}; });
      await expect(service.observeInbox()).rejects.toMatchObject({code:'INTERNAL_ERROR'});
      read.mockImplementation(async (key, signal, check) => {
        const record = await original(key, signal, check);
        if (record) store.update({...record, reason:'changed concurrently'});
        return record;
      });
      await expect(service.observeInbox()).rejects.toMatchObject({code:'INTERNAL_ERROR'});
    } finally {await service.close();}
  });
});
