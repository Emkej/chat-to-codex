import type { WriteRequestRecord } from '../write-requests/types.js';
import type { CommandRecord } from '../command-requests/types.js';
import type { WriteReadBudget } from '../write-requests/read-budget.js';

type RecordType = WriteRequestRecord | CommandRecord;
type Reader<T extends RecordType> = { historyRevision(): number; historyVersion?(check?: () => void): Promise<string>; visitHistory(budget: WriteReadBudget, visit: (record: T) => void): Promise<void> };
const snapshots = new WeakMap<object, {revision: string | number; records: RecordType[]}>();
export async function historyVersion(reader: {historyRevision(): number; historyVersion?(check?: () => void): Promise<string>}, budget: WriteReadBudget): Promise<string | number> {
  budget.check();
  return reader.historyVersion?.(() => budget.check()) ?? reader.historyRevision();
}

// Keep only fields required by the history list. Bodies remain in their authoritative store.
export function compact(record: RecordType): RecordType {
  const base = {id: record.id, kind: record.kind, status: record.status, workspaceId: record.workspaceId,
    worktreeId: record.worktreeId, createdAt: record.createdAt, expiresAt: record.expiresAt, resolvedAt: record.resolvedAt};
  return (record.kind === 'patch'
    ? {...base, files: {length: record.files.length}}
    : {...base, argv: [record.argv[0]], reason: record.reason, startedAt: record.startedAt,
      result: record.result && {exitCode: record.result.exitCode}}) as RecordType;
}

export async function historySnapshot<T extends RecordType>(reader: Reader<T>, budget: WriteReadBudget): Promise<RecordType[]> {
  const revision = await historyVersion(reader, budget), cached = snapshots.get(reader);
  if (cached?.revision === revision) { budget.check(); return cached.records; }
  const records: RecordType[] = [];
  await reader.visitHistory(budget, record => records.push(compact(record)));
  budget.check();
  if (await historyVersion(reader, budget) !== revision) throw new Error('History changed during observation');
  // Running claims can have an in-memory authoritative state after a failed write.
  if (!records.some(record => record.status === 'running')) snapshots.set(reader, {revision, records});
  else snapshots.delete(reader);
  return records;
}
