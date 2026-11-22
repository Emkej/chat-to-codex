import { describe, expect, it, vi } from 'vitest';
import { historyDetail, historyPage, HISTORY_RETENTION_MS } from '../src/inbox/history.js';
import { WriteReadBudget } from '../src/write-requests/read-budget.js';
import type { WriteRequestRecord } from '../src/write-requests/types.js';
import type { CommandRecord } from '../src/command-requests/types.js';
import type { WriteRequestService } from '../src/write-requests/service.js';
import type { CommandRequestService } from '../src/command-requests/service.js';
import { HistoryCatalog } from '../src/inbox/history-catalog.js';

const now = Date.parse('2026-11-22T12:00:00Z');
const date = (n: number) => new Date(n).toISOString();
const id = (prefix: string, n: number) => `${prefix}_${n.toString(16).padStart(24, '0')}`;
function patch(n: number, resolved = now - 1000): WriteRequestRecord {
  return { id: id('wr', n), kind: 'patch', status: 'applied', workspaceId: n % 2 ? 'other' : 'target', approvalMode: 'manual-local',
    files: [], preconditions: [], patch: 'private diff', createdAt: date(now - 5000), resolvedAt: date(resolved) };
}
function command(n: number, exitCode: number | null): CommandRecord {
  return { id: id('cr', n), kind: 'command', status: 'completed', workspaceId: 'target', argv: ['cmd', 'private argument'], cwd: '.', reason: 'test',
    createdAt: date(now - 5000), expiresAt: date(now - 4000), startedAt: date(now - 3000), resolvedAt: date(now - 2000),
    result: { exitCode, signal: null, stdout: 'private output', stderr: '', stdoutTruncated: false, stderrTruncated: false, outputIncomplete: false } };
}
function services(patches: WriteRequestRecord[], commands: CommandRecord[]) {
  const writes = { historyRevision: () => 0, visitHistory: async (_: unknown, visit: (r: WriteRequestRecord) => void) => patches.forEach(visit),
    getHistoryRecord: async (id: string) => patches.find(r => r.id === id) ?? null } as unknown as WriteRequestService;
  const cmds = { historyRevision: () => 0, visitHistory: async (_: unknown, visit: (r: CommandRecord) => void) => commands.forEach(visit),
    getHistoryRecord: async (id: string) => commands.find(r => r.id === id) ?? null } as unknown as CommandRequestService;
  return { writes, cmds };
}
describe('local history observation', () => {
  it('uses only the requested kind when the other catalog is unavailable', async () => {
    const records = [patch(2)], {writes, cmds} = services(records, []);
    writes.historyCatalog = () => new HistoryCatalog(records);
    cmds.historyCatalog = () => undefined;
    cmds.historyVersion = async () => { throw new Error('unrelated store scanned'); };
    const budget = new WriteReadBudget();
    try {
      expect((await historyPage(writes, cmds, {kind:'patch',limit:10}, budget, now)).requests.map(r => r.request_id)).toEqual([records[0].id]);
      writes.historyCatalog = () => undefined;
      expect((await historyPage(writes, cmds, {kind:'patch',limit:10}, budget, now)).requests.map(r => r.request_id)).toEqual([records[0].id]);
    } finally {budget.close();}
  });
  it('merges ordered catalogs across both stores without visiting their source files', async () => {
    const patches = Array.from({length:12}, (_, n) => patch(n)), commands = [command(40, 1)];
    const {writes, cmds} = services(patches, commands);
    writes.historyCatalog = () => new HistoryCatalog(patches);
    cmds.historyCatalog = () => new HistoryCatalog(commands);
    const patchScan = vi.spyOn(writes, 'visitHistory'), commandScan = vi.spyOn(cmds, 'visitHistory');
    const budget = new WriteReadBudget();
    try {
      const page = await historyPage(writes, cmds, {limit:10}, budget, now);
      const next = await historyPage(writes, cmds, {limit:10, cursor:page.next_cursor!}, budget, now);
      expect([...page.requests, ...next.requests]).toHaveLength(13);
      expect((await historyPage(writes, cmds, {failures:true,limit:10}, budget, now)).requests.map(r => r.request_id)).toEqual([id('cr', 40)]);
      expect(patchScan).not.toHaveBeenCalled(); expect(commandScan).not.toHaveBeenCalled();
    } finally { budget.close(); }
  });
  it('reuses body-free snapshots across pages and invalidates only the changed store', async () => {
    const patches = Array.from({length: 12}, (_, n) => patch(n)), commands = [command(40, 0)];
    const {writes, cmds} = services(patches, commands);
    let revision = 0; writes.historyRevision = () => revision;
    const patchScan = vi.spyOn(writes, 'visitHistory'), commandScan = vi.spyOn(cmds, 'visitHistory');
    const budget = new WriteReadBudget();
    try {
      const first = await historyPage(writes, cmds, {limit: 10}, budget, now);
      await historyPage(writes, cmds, {limit: 10, cursor: first.next_cursor!}, budget, now);
      expect(patchScan).toHaveBeenCalledTimes(1); expect(commandScan).toHaveBeenCalledTimes(1);
      patches.push(patch(100)); revision++;
      const changed = await historyPage(writes, cmds, {limit: 100}, budget, now);
      expect(changed.requests.some(row => row.request_id === id('wr', 100))).toBe(true);
      expect(patchScan).toHaveBeenCalledTimes(2); expect(commandScan).toHaveBeenCalledTimes(1);
    } finally { budget.close(); }
  });
  it('filters before bounded pagination, sorts ties by ID, and omits bodies', async () => {
    const { writes, cmds } = services(Array.from({ length: 25 }, (_, n) => patch(n)), [command(40, 1)]);
    const budget = new WriteReadBudget();
    try {
      const first = await historyPage(writes, cmds, { workspace: 'target', limit: 10 }, budget, now);
      const second = await historyPage(writes, cmds, { workspace: 'target', limit: 10, cursor: first.next_cursor! }, budget, now);
      expect(first.requests).toHaveLength(10); expect(second.requests).toHaveLength(4);
      expect(new Set([...first.requests, ...second.requests].map(r => r.request_id)).size).toBe(14);
      expect(JSON.stringify(first)).not.toMatch(/private diff|private argument|private output/);
      const failures = await historyPage(writes, cmds, { failures: true, limit: 10 }, budget, now);
      expect(failures.requests.map(r => r.request_id)).toEqual([id('cr', 40)]);
    } finally { budget.close(); }
  });
  it('enforces exact 30-day cutoff including projected expiry and only returns bodies on opt-in', async () => {
    const recent = patch(1, now - HISTORY_RETENTION_MS + 1000), old = patch(2, now - HISTORY_RETENTION_MS);
    const expired = { ...patch(3), status: 'pending', resolvedAt: undefined, expiresAt: date(now - HISTORY_RETENTION_MS) } as WriteRequestRecord;
    const { writes, cmds } = services([recent, old, expired], [command(4, 0)]);
    const budget = new WriteReadBudget();
    try {
      const page = await historyPage(writes, cmds, { limit: 10 }, budget, now);
      expect(page.requests.map(r => r.request_id)).toEqual([id('cr', 4), id('wr', 1)]);
      expect(await historyDetail(writes, cmds, 'patch', recent.id, true, budget, now)).toMatchObject({ diff: 'private diff' });
      expect(await historyDetail(writes, cmds, 'patch', recent.id, false, budget, now)).not.toHaveProperty('diff');
      await expect(historyDetail(writes, cmds, 'patch', old.id, true, budget, now)).rejects.toThrow();
      expect(await historyDetail(writes, cmds, 'command', id('cr', 4), false, budget, now)).not.toHaveProperty('stdout');
      expect(await historyDetail(writes, cmds, 'command', id('cr', 4), true, budget, now)).toMatchObject({ stdout: 'private output' });
    } finally { budget.close(); }
  });
  it('lists a durable pre-spawn running claim without fabricating a start time', async () => {
    const running = { ...command(4, 0), status: 'running', startedAt: undefined, resolvedAt: undefined, result: undefined } as CommandRecord;
    const { writes, cmds } = services([], [running]);
    const budget = new WriteReadBudget();
    try {
      const page = await historyPage(writes, cmds, { limit: 10 }, budget, now);
      expect(page.requests[0]).toMatchObject({ status: 'running', activity_at: running.createdAt });
      const detail = await historyDetail(writes, cmds, 'command', running.id, true, budget, now);
      expect(detail).not.toHaveProperty('started_at');
    } finally { budget.close(); }
  });
  it('fails closed when a record changes during detail observation', async () => {
    const record = patch(1), { writes, cmds } = services([record], []);
    let revision = 0;
    writes.historyRevision = () => revision;
    writes.getHistoryRecord = async () => { revision++; return record; };
    const budget = new WriteReadBudget();
    try { await expect(historyDetail(writes, cmds, 'patch', record.id, true, budget, now)).rejects.toThrow('History changed'); }
    finally { budget.close(); }
  });
  it('rejects detail if the retention cutoff passes during projection', async () => {
    const record = patch(1, now - HISTORY_RETENTION_MS + 1000), { writes, cmds } = services([record], []);
    const budget = new WriteReadBudget(), base = performance.now();
    const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(base).mockReturnValueOnce(base).mockReturnValueOnce(base).mockReturnValueOnce(base).mockReturnValue(base + 1500);
    try { await expect(historyDetail(writes, cmds, 'patch', record.id, true, budget, now)).rejects.toThrow('unavailable'); }
    finally { clock.mockRestore(); budget.close(); }
  });
});
