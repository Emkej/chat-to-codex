import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { WriteRequestRecord } from '../write-requests/types.js';
import type { CommandRecord } from '../command-requests/types.js';

type RecordType = WriteRequestRecord | CommandRecord;
type Control = { signal: AbortSignal; check(): void };
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const identity = (stat: fs.BigIntStats) => `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
export const sourceStamp = (stat: fs.BigIntStats) => `${stat.ino}:${stat.size}:${stat.mtimeNs}`;
export const fullSourceStamp = (stat: fs.BigIntStats) => `read:${identity(stat)}`;
const stampKey = Symbol('history-source-stamp');
export function stampRecord<T extends RecordType>(record: T, stat: fs.BigIntStats): T {
  Object.defineProperty(record, stampKey, {value: fullSourceStamp(stat)});
  return record;
}

/** Derived metadata only; authoritative request files always own lifecycle and details. */
export class PersistentHistoryIndex {
  private readonly directory: string;
  constructor(private readonly source: string) { this.directory = `${source}-history-index-v1`; }

  private compact(record: RecordType): Record<string, unknown> {
    const base = {id: record.id, kind: record.kind, status: record.status, workspaceId: record.workspaceId,
      ...(record.worktreeId === undefined ? {} : {worktreeId: record.worktreeId}), createdAt: record.createdAt,
      ...(record.expiresAt === undefined ? {} : {expiresAt: record.expiresAt}),
      ...(record.resolvedAt === undefined ? {} : {resolvedAt: record.resolvedAt})};
    return record.kind === 'patch' ? {...base, fileCount: record.files.length} : {...base,
      executable: record.argv[0], reason: record.reason, ...(record.startedAt === undefined ? {} : {startedAt: record.startedAt}),
      ...(record.result === undefined ? {} : {exitCode: record.result.exitCode})};
  }

  /** Best-effort maintenance cannot change a successful authoritative write. */
  save(record: RecordType, expectedStamp = (record as RecordType & {[stampKey]?: string})[stampKey]): void {
    if (!expectedStamp) return;
    let temp: string | undefined;
    let dirFd: number | undefined;
    try {
      const stat = fs.lstatSync(path.join(this.source, `${record.id}.json`), {bigint: true});
      if (!stat.isFile() || (expectedStamp.startsWith('read:') ? `read:${identity(stat)}` !== expectedStamp : sourceStamp(stat) !== expectedStamp)) return;
      const payload = {version: 1, source: identity(stat), record: this.compact(record)};
      const body = JSON.stringify(payload), data = JSON.stringify({payload, checksum: digest(body)});
      fs.mkdirSync(this.directory, {recursive: true, mode: 0o700});
      dirFd = fs.openSync(this.directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      fs.fchmodSync(dirFd, 0o700);
      const parent = process.platform === 'linux' ? `/proc/self/fd/${dirFd}` : this.directory;
      let existingFd: number | undefined;
      try {
        existingFd = fs.openSync(path.join(parent, `${record.id}.json`), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        const existing = fs.fstatSync(existingFd);
        if (existing.isFile() && (existing.mode & 0o777) === 0o600 && existing.size === Buffer.byteLength(data) && existing.size <= 65536 && fs.readFileSync(existingFd, 'utf8') === data) return;
      } catch { /* Missing or damaged index is rebuilt below. */ }
      finally { if (existingFd !== undefined) fs.closeSync(existingFd); }
      temp = path.join(parent, `.${record.id}.${randomBytes(8).toString('hex')}.tmp`);
      fs.writeFileSync(temp, data, {mode: 0o600, flag: 'wx'});
      fs.renameSync(temp, path.join(parent, `${record.id}.json`));
    } catch { if (temp) { try { fs.unlinkSync(temp); } catch {} } }
    finally { if (dirFd !== undefined) { try { fs.closeSync(dirFd); } catch { /* index failure cannot undo the source write */ } } }
  }

  remove(id: string): boolean {
    let fd: number | undefined;
    try {
      fd = fs.openSync(this.directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      const parent = process.platform === 'linux' ? `/proc/self/fd/${fd}` : this.directory;
      fs.unlinkSync(path.join(parent, `${id}.json`));
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(code)) return true;
      if (['EACCES', 'EPERM'].includes(code)) return false;
      throw error;
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }

  async sweep(progress?: () => void): Promise<void> {
    let handle: fs.promises.FileHandle | undefined;
    try {
      try { handle = await fs.promises.open(this.directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW); }
      catch (error) { if (['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return; throw error; }
      const parent = process.platform === 'linux' ? `/proc/self/fd/${handle.fd}` : this.directory;
      const entries = await fs.promises.readdir(parent), source = new Set(await fs.promises.readdir(this.source));
      let scanned = 0;
      for (const name of entries) {
        if ((/^(wr|cr)_[a-f0-9]{24}\.json$/.test(name) && !source.has(name)) || /^\.(wr|cr)_[a-f0-9]{24}\.[a-f0-9]{16}\.tmp$/.test(name)) {
          try { await fs.promises.unlink(path.join(parent, name)); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        }
        if (++scanned % 256 === 0) {progress?.(); await new Promise<void>(resolve => setImmediate(resolve));}
      }
      progress?.();
    } finally { await handle?.close(); }
  }

  async read(id: string, control: Control): Promise<RecordType | null> {
    control.check();
    if (!/^(wr|cr)_[a-f0-9]{24}$/.test(id)) return null;
    let handle: fs.promises.FileHandle | undefined;
    try {
      const source = await fs.promises.lstat(path.join(this.source, `${id}.json`), {bigint: true});
      if (!source.isFile()) return null;
      const directoryStat = await fs.promises.lstat(this.directory);
      if (!directoryStat.isDirectory() || (directoryStat.mode & 0o777) !== 0o700) return null;
      handle = await fs.promises.open(path.join(this.directory, `${id}.json`), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const indexStat = await handle.stat();
      if (!indexStat.isFile() || (indexStat.mode & 0o777) !== 0o600 || indexStat.size > 65536) return null;
      const envelope: unknown = JSON.parse(await handle.readFile({encoding: 'utf8', signal: control.signal}));
      control.check();
      if (!envelope || typeof envelope !== 'object') return null;
      const {payload, checksum} = envelope as {payload?: {version?: number; source?: string; record?: Record<string, unknown>}; checksum?: string};
      if (!payload || payload.version !== 1 || payload.source !== identity(source) || typeof checksum !== 'string' || checksum !== digest(JSON.stringify(payload))) return null;
      const after = await fs.promises.lstat(path.join(this.source, `${id}.json`), {bigint: true});
      control.check();
      if (!after.isFile() || identity(after) !== identity(source)) return null;
      const r = payload.record;
      const date = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value));
      if (!r || r.id !== id || !['patch', 'command'].includes(String(r.kind)) || (r.kind === 'patch') !== id.startsWith('wr_') || typeof r.status !== 'string' ||
        typeof r.workspaceId !== 'string' || !r.workspaceId || r.workspaceId.length > 4096 || typeof r.createdAt !== 'string' ||
        (r.worktreeId !== undefined && (typeof r.worktreeId !== 'string' || !r.worktreeId || r.worktreeId.length > 4096)) ||
        !date(r.createdAt) || (r.expiresAt !== undefined && !date(r.expiresAt)) || (r.resolvedAt !== undefined && !date(r.resolvedAt)) ||
        (r.status === 'pending' && !date(r.expiresAt)) || (!['pending', 'running'].includes(r.status) && !date(r.resolvedAt))) return null;
      if (r.kind === 'patch') {
        if (!['pending', 'applied', 'rejected', 'stale', 'expired', 'failed'].includes(r.status) || !Number.isSafeInteger(r.fileCount) || (r.fileCount as number) < 0) return null;
        return {...r, files: {length: r.fileCount}} as unknown as RecordType;
      }
      if (!['pending', 'running', 'completed', 'failed', 'interrupted', 'rejected', 'expired'].includes(r.status) ||
        typeof r.executable !== 'string' || !r.executable || Buffer.byteLength(r.executable) > 32768 || typeof r.reason !== 'string' || !r.reason || [...r.reason].length > 500 ||
        (r.startedAt !== undefined && !date(r.startedAt)) ||
        (['completed', 'failed', 'interrupted'].includes(r.status) && r.exitCode === undefined) ||
        (r.exitCode !== undefined && r.exitCode !== null && !Number.isSafeInteger(r.exitCode))) return null;
      return {...r, argv: [r.executable], ...(r.exitCode !== undefined ? {result: {exitCode: r.exitCode}} : {})} as unknown as RecordType;
    } catch { control.check(); return null; }
    finally { await handle?.close(); }
  }
}
