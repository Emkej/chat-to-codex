import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startBroker, type Broker } from '../src/broker/server.js';
import { CommandRequestStore } from '../src/command-requests/store.js';
import { readBatch } from '../src/cli/inbox-batch.js';
import { isolateStateDir, makeTmpDir } from './helpers.js';
import * as targetStatus from '../src/agent-requests/target-status.js';
import { readInbox } from '../src/cli/inbox.js';

let broker: Broker | undefined;
afterEach(async () => { await broker?.close(); broker = undefined; vi.restoreAllMocks(); });
const id = (n: number) => `cr_${n.toString(16).padStart(24, '0')}`;
describe('batch inbox observations', () => {
  it('reads agent status without loading prompts or checking Git, while review detail checks Git', async () => {
    const state = isolateStateDir(), root = makeTmpDir('agent-batch-target');
    broker = await startBroker({ stateDir: state, port: 0, authStoreFile: path.join(state, 'auth.json') });
    const workspaceId = broker.registry.register({ root }).id;
    const request = broker.agentRequests!.create({ workspaceId, prompt: 'private task', model: 'luna', effort: 'low' });
    const store = (broker.agentRequests as any).options.store;
    const get = vi.spyOn(store, 'get'), git = vi.spyOn(targetStatus, 'targetDirty');
    const rows: any[] = [];
    await readBatch([request.id], broker.installation.installationId, new AbortController().signal, item => rows.push(item));
    expect(rows).toMatchObject([{ id: request.id, status: 'pending' }]);
    expect(get).not.toHaveBeenCalled(); expect(git).not.toHaveBeenCalled();
    const originalFetch = globalThis.fetch;
    const legacy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      return originalFetch(url.replace('&status=true', ''), init);
    });
    const oldRows: any[] = [];
    await readBatch([request.id], broker.installation.installationId, new AbortController().signal, item => oldRows.push(item));
    expect(oldRows).toEqual(rows);
    legacy.mockRestore(); git.mockClear();
    await readInbox({ id: request.id, expectedInstallation: broker.installation.installationId });
    expect(get).toHaveBeenCalled(); expect(git).toHaveBeenCalledOnce();
    store.update({ ...store.get(request.id), status: 'running' });
    git.mockClear();
    await readInbox({ id: request.id, expectedInstallation: broker.installation.installationId });
    expect(git).not.toHaveBeenCalled();
  });
  it('streams individual verified and missing results without mutation', async () => {
    const state = isolateStateDir(); broker = await startBroker({stateDir: state, port: 0, authStoreFile: path.join(state, 'auth.json')});
    const store = (broker.commandRequests as any).options.store as CommandRequestStore;
    const now = new Date().toISOString(), expires = new Date(Date.now() + 3600000).toISOString();
    store.create({id:id(1), kind:'command', status:'pending', workspaceId:'ws', argv:['echo'], cwd:'.', reason:'test', createdAt:now, expiresAt:expires});
    const results: any[] = [];
    await readBatch([id(1), id(2)], broker.installation.installationId, new AbortController().signal, item => results.push(item));
    expect(results).toEqual([{schema_version:1,id:id(1),status:'pending',expires_at:expires},{schema_version:1,id:id(2),status:'not_found'}]);
    expect(store.get(id(1))?.status).toBe('pending');
    const cli = await promisify(execFile)(process.execPath, ['--import','tsx',path.resolve('src/cli/index.ts'),'inbox-batch','--expected-installation',broker.installation.installationId,'--ids',JSON.stringify([id(1),id(2)]),'--json'], {env:{...process.env,C2C_STATE_DIR:state}});
    expect(cli.stdout.trim().split('\n').map(line => JSON.parse(line))).toEqual(results);
    const controller = new AbortController(), partial: unknown[] = [];
    await expect(readBatch([id(1),id(2)], broker.installation.installationId, controller.signal, item => { partial.push(item); controller.abort(); })).rejects.toThrow();
    expect(partial).toEqual([results[0]]);
  });
  it('rejects invalid input and preserves unavailability on installation mismatch', async () => {
    const state = isolateStateDir(); broker = await startBroker({stateDir:state,port:0,authStoreFile:path.join(state,'auth.json')});
    const installation = broker.installation.installationId, signal = new AbortController().signal;
    await expect(readBatch([id(1),id(1)], installation, signal, () => {})).rejects.toThrow();
    await expect(readBatch(Array.from({length:101},(_,i)=>id(i)), installation, signal, () => {})).rejects.toThrow();
    const results: any[]=[]; await readBatch([id(1)], 'c2c_inst_aaaaaaaaaaaaaaaaaaaaaa', signal, item=>results.push(item));
    expect(results).toEqual([{schema_version:1,id:id(1),status:'unavailable'}]);
    const controller = new AbortController(); controller.abort();
    await expect(readBatch([id(1)], installation, controller.signal, () => {})).rejects.toThrow();
  });
  it('returns exactly one result per ID at the tracking limit', async () => {
    const state = isolateStateDir(); broker = await startBroker({stateDir:state,port:0,authStoreFile:path.join(state,'auth.json')});
    const store = (broker.commandRequests as any).options.store as CommandRequestStore;
    const now = new Date().toISOString(), expires = new Date(Date.now()+3600000).toISOString();
    for (let n=0; n<100; n++) store.create({id:id(n),kind:'command',status:'pending',workspaceId:'ws',argv:['echo'],cwd:'.',reason:'test',createdAt:now,expiresAt:expires});
    const results: any[] = [];
    await readBatch(Array.from({length:100},(_,n)=>id(n)),broker.installation.installationId,new AbortController().signal,item=>results.push(item));
    expect(results).toHaveLength(100);
    expect(results.map(x=>x.id)).toEqual(Array.from({length:100},(_,n)=>id(n)));
    expect(results.every(x=>x.status==='pending' && x.expires_at===expires)).toBe(true);
  });
  it.skipIf(process.env.C2C_TEST_WSL !== '1')('preserves JSON argument boundaries through Windows WSL dispatch', async () => {
    const state = isolateStateDir(); broker = await startBroker({stateDir:state,port:0,authStoreFile:path.join(state,'auth.json')});
    const wsl = '/mnt/c/Windows/System32/wsl.exe', run = promisify(execFile);
    const listing = await run(wsl,['--list','--running','--quiet'],{encoding:'buffer'});
    expect(listing.stdout.toString('utf16le').split(/\r?\n/).some(x=>x.trim()==='Ubuntu')).toBe(true);
    const result = await run(wsl,['-d','Ubuntu','--exec','/usr/bin/env',`C2C_STATE_DIR=${state}`,process.execPath,'--import','tsx',path.resolve('src/cli/index.ts'),'inbox-batch','--expected-installation',broker.installation.installationId,'--ids',JSON.stringify([id(1),id(2)]),'--json']);
    expect(result.stdout.trim().split('\n').map(line=>JSON.parse(line))).toEqual([{schema_version:1,id:id(1),status:'not_found'},{schema_version:1,id:id(2),status:'not_found'}]);
  });
});
