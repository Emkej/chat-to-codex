import { describe, expect, it } from 'vitest';
import { AgentChanges } from '../src/agent-requests/changes.js';
import type { AgentRecord } from '../src/agent-requests/store.js';
import { makeTmpDir } from './helpers.js';

function record(id: number, status: AgentRecord['status'] = 'running'): AgentRecord {
  return { id: `ar_${id.toString(16).padStart(24, '0')}`, kind: 'agent', status, workspaceId: 'w', targetRoot: '/tmp', prompt: 'test', model: 'model', effort: 'low', createdAt: '2026-01-01T00:00:00Z', expiresAt: '2026-01-01T01:00:00Z' };
}

describe('agent change journal', () => {
  it('baselines active records without replaying old terminal records', () => {
    const changes = new AgentChanges(makeTmpDir('changes'), [record(1), record(2, 'completed'), { ...record(3, 'unknown'), inactiveVerifiedAt: '2026-01-01T00:00:00Z' }]);
    const baseline = changes.read();
    expect(baseline.reset).toBe(true);
    expect(baseline.rows.map(row => row.id)).toEqual([record(1).id]);
    changes.changed({ ...record(1, 'completed'), changeSequence: changes.reserve() });
    expect(changes.read(baseline.cursor)).toMatchObject({ reset: false, more: false, rows: [{ id: record(1).id, status: 'completed' }] });
  });
  it('pages stable sequence positions while more changes arrive', () => {
    const changes = new AgentChanges(makeTmpDir('changes'), []), baseline = changes.read();
    for (let n = 1; n <= 30; n++) changes.changed({ ...record(n, 'completed'), changeSequence: changes.reserve() });
    const first = changes.read(baseline.cursor);
    expect(first.rows).toHaveLength(25); expect(first.more).toBe(true);
    changes.changed({ ...record(31, 'completed'), changeSequence: changes.reserve() });
    const second = changes.read(first.cursor);
    expect(second.rows).toHaveLength(6); expect(second.more).toBe(false);
    expect(new Set([...first.rows, ...second.rows].map(row => row.id)).size).toBe(31);
    expect(changes.read(first.rows[9]!.cursor).rows[0]!.id).toBe(record(11).id);
  });
  it('retains changes across restart and still delivers retained records after pruning', () => {
    const dir = makeTmpDir('changes'), changes = new AgentChanges(dir, []), baseline = changes.read();
    const first = { ...record(1, 'completed'), changeSequence: changes.reserve() }; changes.changed(first);
    const second = { ...record(2), changeSequence: changes.reserve() }; changes.changed(second);
    const restarted = new AgentChanges(dir, [first, second]).read(baseline.cursor);
    expect(restarted.reset).toBe(false); expect(restarted.rows.map(row => row.id)).toEqual([first.id, second.id]);
    changes.removed(first.id);
    const afterPrune = changes.read(baseline.cursor);
    expect(afterPrune.reset).toBe(false); expect(afterPrune.rows.map(row => row.id)).toEqual([second.id]);
    expect(() => changes.read('../bad')).toThrow();
  });
});
