import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { AgentMetadata } from './store.js';

type Entry = { id: string; status: AgentMetadata['status']; inactive: boolean; sequence: number };
type Metadata = { epoch: string; sequence: number };
const tracked = new Set(['starting', 'running', 'unknown', 'completed', 'failed', 'interrupted']);
const active = (row: Entry) => ['starting', 'running', 'unknown'].includes(row.status) && !row.inactive;

/** Each record owns its latest sequence; metadata reserves numbers before record publication. */
export class AgentChanges {
  private readonly file: string;
  private metadata: Metadata;
  private readonly current = new Map<string, Entry>();
  constructor(stateDir: string, records: AgentMetadata[]) {
    this.file = path.join(stateDir, 'agent-changes.json');
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const value = raw as Metadata;
      if (!value || Object.keys(value).sort().join() !== 'epoch,sequence' || !/^[a-f0-9]{32}$/.test(value.epoch) || !Number.isSafeInteger(value.sequence) || value.sequence < 0 || value.sequence > 999_999_999_999_999) throw new Error();
      this.metadata = value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Agent change state unavailable');
      this.metadata = { epoch: randomBytes(16).toString('hex'), sequence: 0 };
      this.save(this.metadata);
    }
    for (const record of records) {
      if ((record.changeSequence ?? 0) > this.metadata.sequence) throw new Error('Agent change state unavailable');
      this.current.set(record.id, this.row(record));
    }
  }
  private save(value: Metadata): void {
    const temporary = `${this.file}.${randomBytes(8).toString('hex')}.tmp`;
    let fd: number | undefined;
    try {
      fd = fs.openSync(temporary, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      fs.writeFileSync(fd, JSON.stringify(value)); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
      fs.renameSync(temporary, this.file);
      const dir = fs.openSync(path.dirname(this.file), fs.constants.O_RDONLY);
      try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    } finally { if (fd !== undefined) fs.closeSync(fd); try { fs.unlinkSync(temporary); } catch { /* already moved */ } }
  }
  reserve(): number {
    if (this.metadata.sequence >= 999_999_999_999_999) throw new Error('Agent change capacity reached');
    const next = { ...this.metadata, sequence: this.metadata.sequence + 1 };
    this.save(next); this.metadata = next; return next.sequence;
  }
  private row(record: AgentMetadata): Entry {
    return { id: record.id, status: record.status, inactive: Boolean(record.inactiveVerifiedAt), sequence: record.changeSequence ?? 0 };
  }
  changed(record: AgentMetadata): void { this.current.set(record.id, this.row(record)); }
  removed(id: string): void { this.current.delete(id); }
  read(cursor?: string): { reset: boolean; cursor: string; more: boolean; rows: Array<{ id: string; status: string; inactive: boolean; cursor: string }> } {
    const match = cursor?.match(/^([a-f0-9]{32})-([0-9]{1,15})$/);
    if (cursor && !match) throw new Error('Invalid agent cursor');
    const sequence = match ? Number(match[2]) : -1;
    const { epoch, sequence: latest } = this.metadata;
    // Pruned records need no replay; retained records after the cursor must still be delivered.
    const reset = !match || match[1] !== epoch || !Number.isSafeInteger(sequence) || sequence > latest;
    const pending = reset ? [] : [...this.current.values()].filter(e => e.sequence > sequence && tracked.has(e.status)).sort((a, b) => a.sequence - b.sequence);
    const rows = reset ? [...this.current.values()].filter(active) : pending.slice(0, 25);
    const next = reset || pending.length <= 25 ? latest : rows.at(-1)!.sequence;
    return { reset, cursor: `${epoch}-${next}`, more: !reset && pending.length > 25, rows: rows.map(({ id, status, inactive, sequence: n }) => ({ id, status, inactive, cursor: `${epoch}-${reset ? latest : n}` })) };
  }
}
