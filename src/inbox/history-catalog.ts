import { compare, failure, item, type HistoryItem, type RecordType } from './history.js';
import { HISTORY_RETENTION_MS } from './retention.js';
import { HistoryOrdered } from './history-ordered.js';
import { compact } from './history-cache.js';

type Cursor = Pick<HistoryItem, 'activity_at' | 'request_id'>;
type Bucket = 'terminal' | 'pending' | 'running';
type Entry = { row: HistoryItem; bucket: Bucket; groups: string[] };
type Group = Record<Bucket, HistoryOrdered>;
const key = (workspace: string | undefined, failures: boolean) => JSON.stringify([workspace ?? null, failures]);

/** Broker-owned derived metadata. Rebuilt from source records on every startup. */
export class HistoryCatalog {
  private readonly entries = new Map<string, Entry>();
  private readonly groups = new Map<string, Group>();
  private readonly pendingRecords = new Map<string, RecordType>();
  constructor(records: RecordType[]) {
    for (const record of records) this.put(record);
  }

  static async build(records: RecordType[], progress?: () => void): Promise<HistoryCatalog> {
    const catalog = new HistoryCatalog([]);
    for (let i = 0; i < records.length; i++) {
      catalog.put(records[i]);
      if ((i + 1) % 256 === 0) { progress?.(); await new Promise<void>(resolve => setImmediate(resolve)); }
    }
    progress?.();
    return catalog;
  }

  remove(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    for (const groupKey of entry.groups) {
      const group = this.groups.get(groupKey)!;
      const rows = group[entry.bucket];
      rows.remove(entry.row);
      if (!group.terminal.size && !group.pending.size && !group.running.size) this.groups.delete(groupKey);
    }
    this.entries.delete(id);
    this.pendingRecords.delete(id);
  }

  put(record: RecordType): void {
    this.remove(record.id);
    const bucket: Bucket = record.status === 'pending' ? 'pending' : record.status === 'running' ? 'running' : 'terminal';
    const projected = bucket === 'pending' ? {...record, status:'expired', resolvedAt:record.expiresAt} as RecordType : record;
    const row = item(projected), groups = [key(undefined, false), key(record.workspaceId, false)];
    if (failure(projected)) groups.push(key(undefined, true), key(record.workspaceId, true));
    for (const groupKey of groups) {
      let group = this.groups.get(groupKey);
      if (!group) { group = {terminal:new HistoryOrdered(), pending:new HistoryOrdered(), running:new HistoryOrdered()}; this.groups.set(groupKey, group); }
      const rows = group[bucket];
      rows.add(row);
    }
    this.entries.set(record.id, {row, bucket, groups});
    if (bucket === 'pending') {
      const metadata = compact(record);
      if (metadata.kind === 'command') metadata.argv = [metadata.argv[0].slice(0, 256)];
      this.pendingRecords.set(record.id, metadata);
    }
  }

  pending(): Iterable<RecordType> { return this.pendingRecords.values(); }

  *maintenance(now: number): Iterable<string> {
    const group = this.groups.get(key(undefined, false));
    if (!group) return;
    for (const [bucket, cutoff] of [['pending', now], ['terminal', now - HISTORY_RETENTION_MS]] as const) {
      const cursor = {activity_at:new Date(cutoff).toISOString(), request_id:''};
      for (const row of group[bucket].from(cursor, true)) yield row.request_id;
    }
  }

  page(workspace: string | undefined, failures: boolean, cursor: Cursor | undefined, limit: number, now: number): {rows: HistoryItem[]; nextBoundary: number} {
    const group = this.groups.get(key(workspace, failures));
    if (!group) return {rows:[], nextBoundary:Infinity};
    const rows: HistoryItem[] = [];
    let nextBoundary = Infinity;
    const cutoff = now - HISTORY_RETENTION_MS;
    for (const bucket of ['terminal', 'pending', 'running'] as const) {
      const source = group[bucket];
      let start = cursor;
      if (bucket === 'pending') {
        const threshold = {activity_at:new Date(now).toISOString(), request_id:''};
        const nextPending = source.before(threshold);
        if (nextPending) nextBoundary = Math.min(nextBoundary, Date.parse(nextPending.activity_at));
        if (!start || compare(start, threshold) < 0) start = threshold;
      }
      let copied = 0;
      for (const row of source.from(start, !!start)) {
        if (copied++ >= limit) break;
        const activity = Date.parse(row.activity_at);
        if (bucket !== 'running' && activity <= cutoff) break;
        if (bucket !== 'running') nextBoundary = Math.min(nextBoundary, activity + HISTORY_RETENTION_MS);
        rows.push(row);
      }
    }
    rows.sort(compare);
    return {rows:rows.slice(0, limit), nextBoundary};
  }
}
