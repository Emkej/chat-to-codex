import { describe, expect, it } from 'vitest';
import { HistoryCatalog } from '../src/inbox/history-catalog.js';
import { compare, failure, item, project, HISTORY_RETENTION_MS, type RecordType } from '../src/inbox/history.js';

const now = Date.parse('2026-11-22T12:00:00.000Z');
const iso = (time: number) => new Date(time).toISOString();
function record(i: number): RecordType {
  const base = {id:`wr_${i.toString(16).padStart(24, '0')}`,kind:'patch' as const,workspaceId:i % 3 ? 'a' : 'b',
    approvalMode:'manual-local' as const,files:[],preconditions:[],createdAt:iso(now - i * 1000)};
  if (i % 4 === 0) return {...base,status:'pending',patch:'body',expiresAt:iso(now + (i % 12 - 4) * 1000)};
  return {...base,status:i % 4 === 1 ? 'failed' : 'rejected',resolvedAt:iso(now - (i % 8) * 1000)};
}
function expected(records: RecordType[], workspace?: string, failures = false) {
  return records.map(r => project(r, now)).filter((r): r is RecordType => !!r)
    .filter(r => (!workspace || r.workspaceId === workspace) && (!failures || failure(r))).map(item).sort(compare);
}

describe('ordered history catalog', () => {
  it('reports completed catalog batches and produces the same ordering', async () => {
    const records = Array.from({length:600}, (_, i) => record(i));
    let ticks = 0;
    const catalog = await HistoryCatalog.build(records, () => {ticks++;});
    expect(ticks).toBe(3);
    expect(catalog.page(undefined, false, undefined, 1000, now).rows).toEqual(expected(records));
  });
  it('selects pending and retention candidates at exact cutoffs and tracks updates', () => {
    const active = {...record(0), expiresAt:iso(now + 1)} as RecordType;
    const expired = {...record(4), expiresAt:iso(now)} as RecordType;
    const old = {...record(1), resolvedAt:iso(now - HISTORY_RETENTION_MS)} as RecordType;
    const recent = {...record(2), resolvedAt:iso(now - HISTORY_RETENTION_MS + 1)} as RecordType;
    const catalog = new HistoryCatalog([active, expired, old, recent]);
    expect([...catalog.pending()].map(r => r.id)).toEqual([active.id, expired.id]);
    expect(new Set(catalog.maintenance(now))).toEqual(new Set([expired.id, old.id]));
    catalog.put({...active, status:'rejected',resolvedAt:iso(now)} as RecordType);
    expect([...catalog.pending()].map(r => r.id)).toEqual([expired.id]);
  });
  it('matches source projection and cursor pages for filters, ties and mutations', () => {
    const records = Array.from({length:150}, (_, i) => record(i));
    records.push({...record(201),status:'rejected',resolvedAt:iso(now - HISTORY_RETENTION_MS)} as RecordType);
    records.push({...record(202),status:'rejected',resolvedAt:iso(now - HISTORY_RETENTION_MS + 1)} as RecordType);
    const catalog = new HistoryCatalog(records);
    for (const workspace of [undefined, 'a', 'b', 'missing']) for (const failures of [false, true]) {
      const all = expected(records, workspace, failures), actual = [];
      let cursor: {activity_at:string;request_id:string} | undefined;
      for (;;) {
        const page = catalog.page(workspace, failures, cursor, 11, now).rows;
        if (!page.length) break;
        actual.push(...page); cursor = page.at(-1);
      }
      expect(actual).toEqual(all);
    }
    const replacement = {...record(3),status:'failed',resolvedAt:iso(now)} as RecordType;
    catalog.put(replacement); records[3] = replacement;
    catalog.remove(records[4].id); records.splice(4, 1);
    expect(catalog.page(undefined, false, undefined, 1000, now).rows).toEqual(expected(records));
  });
  it('exposes pending requests exactly at expiry and drops terminal records at retention', () => {
    const pending = {...record(0),expiresAt:iso(now + 1)} as RecordType;
    const terminal = {...record(1),resolvedAt:iso(now - HISTORY_RETENTION_MS + 1)} as RecordType;
    const catalog = new HistoryCatalog([pending, terminal]);
    const before = catalog.page(undefined, false, undefined, 10, now);
    expect(before.rows.map(row => row.request_id)).toEqual([terminal.id]);
    expect(before.nextBoundary).toBe(now + 1);
    expect(catalog.page(undefined, false, undefined, 10, now + 1).rows.map(row => row.request_id)).toEqual([pending.id]);
  });
  it('indexes running and failed commands and reflects live changes between pages', () => {
    const first = {id:`cr_${'1'.repeat(24)}`,kind:'command',status:'running',workspaceId:'a',argv:['echo'],cwd:'.',reason:'test',createdAt:iso(now-2000),expiresAt:iso(now+1000),startedAt:iso(now-1000)} as RecordType;
    const second = {...first,id:`cr_${'2'.repeat(24)}`,status:'completed',resolvedAt:iso(now-2000),result:{exitCode:1}} as unknown as RecordType;
    const catalog = new HistoryCatalog([first, second]);
    expect(catalog.page('a', true, undefined, 10, now).rows.map(row => row.request_id)).toEqual([second.id]);
    const page = catalog.page('a', false, undefined, 1, now).rows;
    catalog.put({...first,status:'completed',resolvedAt:iso(now),result:{exitCode:0}} as unknown as RecordType);
    expect(catalog.page('a', false, page[0], 10, now).rows.map(row => row.request_id)).toEqual([second.id]);
  });
});
