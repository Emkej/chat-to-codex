import { describe, expect, it } from 'vitest';
import { CommandRequestService } from '../src/command-requests/service.js';
import { CommandRequestStore } from '../src/command-requests/store.js';
import { TargetReservations } from '../src/broker/target-reservations.js';
import { Workspace } from '../src/workspace/manager.js';
import { makeTmpDir } from './helpers.js';

describe('command reservations during recovery', () => {
  it('blocks agent starts across repeated restarts until explicit local resolution', async () => {
    const workspace = new Workspace(makeTmpDir('command-recovery-workspace'));
    const store = new CommandRequestStore(makeTmpDir('command-recovery-state'));
    const id = `cr_${'d'.repeat(24)}`;
    store.create({ id, kind: 'command', status: 'running', workspaceId: 'ws', argv: ['true'], cwd: '.', reason: 'synthetic',
      createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600000).toISOString(), reservationRoot: workspace.root });
    const first = new TargetReservations();
    const options = { store, resolveTarget: (workspaceId: string) => ({ workspace, workspaceId }) };
    const service = new CommandRequestService({ ...options, reservations: first });
    await service.initialize();
    expect(store.get(id)).toMatchObject({ status: 'interrupted', resolutionCode: 'BROKER_RESTART', recoveryBlocked: true });
    expect(first.tryAgent(workspace.root)).toBeUndefined();
    await service.close();
    const second = new TargetReservations();
    const restarted = new CommandRequestService({ ...options, reservations: second });
    await restarted.initialize();
    expect(second.tryAgent(workspace.root)).toBeUndefined();
    expect(restarted.recoveryBlocks()).toEqual([{ id, workspaceId: 'ws' }]);
    await restarted.resolveRecovery(id);
    expect(restarted.recoveryBlocks()).toEqual([]);
    expect(store.get(id)?.recoveryBlocked).toBeUndefined();
    const release = second.tryAgent(workspace.root);
    expect(release).toBeTypeOf('function');
    release!();
    await restarted.close();
  });
});
