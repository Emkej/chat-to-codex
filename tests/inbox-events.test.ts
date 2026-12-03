import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { InboxEvents } from '../src/broker/inbox-events.js';
import { CommandRequestStore } from '../src/command-requests/store.js';
import { makeTmpDir } from './helpers.js';

class FakeResponse extends EventEmitter {
  code = 0; frames: string[] = []; destroyed = false;
  constructor(private readonly writable = true) { super(); }
  status(code: number) { this.code = code; return this; }
  set() { return this; }
  write(frame: string) { this.frames.push(frame); return this.writable; }
  end() { this.emit('close'); return this; }
  destroy() { this.destroyed = true; this.emit('close'); return this; }
}
const req = {} as Request;
const asResponse = (res: FakeResponse) => res as unknown as Response;

describe('in-memory invalidation publisher', () => {
  it('negotiates payload-free output events only for opted-in watchers', () => {
    const publisher = new InboxEvents(), legacy = new FakeResponse(), modern = new FakeResponse();
    publisher.subscribe(req, asResponse(legacy));
    publisher.subscribe({ query: { live_output: '1' } } as unknown as Request, asResponse(modern));
    publisher.output();
    expect(legacy.frames).toHaveLength(1);
    expect(modern.frames).toEqual(['data: {"schema_version":1,"event":"ready","live_output":true}\n\n', 'data: {"schema_version":1,"event":"output"}\n\n']);
    publisher.close();
  });
  it('sends progress only to opted-in watchers and preserves old changed semantics', () => {
    const publisher = new InboxEvents(), legacy = new FakeResponse(), modern = new FakeResponse(), changed = vi.fn();
    publisher.subscribe(req, asResponse(legacy));
    publisher.subscribe({ query: { progress: '1' } } as unknown as Request, asResponse(modern));
    publisher.onChanged(changed);
    publisher.progress();
    expect(legacy.frames[1]).toContain('"event":"changed"');
    expect(modern.frames[1]).toContain('"event":"progress"');
    expect(changed).not.toHaveBeenCalled();
    publisher.changed();
    expect(modern.frames[2]).toContain('"event":"changed"');
    expect(changed).toHaveBeenCalledOnce();
    publisher.close();
  });
  it('bounds subscribers, rejects slow clients, and clears heartbeat timers on close', () => {
    vi.useFakeTimers();
    try {
      const publisher = new InboxEvents(), clients = Array.from({ length: 32 }, () => new FakeResponse());
      for (const client of clients) publisher.subscribe(req, asResponse(client));
      const overLimit = new FakeResponse(); publisher.subscribe(req, asResponse(overLimit));
      expect(overLimit.code).toBe(503);
      expect(clients.every(c => c.frames[0] === 'data: {"schema_version":1,"event":"ready"}\n\n')).toBe(true);
      publisher.changed();
      expect(clients.every(c => c.frames[1] === 'data: {"schema_version":1,"event":"changed"}\n\n')).toBe(true);
      vi.advanceTimersByTime(15_000);
      expect(clients.every(c => c.frames[2] === ': heartbeat\n\n')).toBe(true);
      clients[0].end();
      const slow = new FakeResponse(false); publisher.subscribe(req, asResponse(slow));
      expect(slow.destroyed).toBe(true);
      const replacement = new FakeResponse(); publisher.subscribe(req, asResponse(replacement));
      expect(replacement.code).toBe(200);
      replacement.emit('error', new Error('closed'));
      expect(replacement.destroyed).toBe(true);
      publisher.close();
      expect(vi.getTimerCount()).toBe(0);
      const closed = new FakeResponse(); publisher.subscribe(req, asResponse(closed));
      expect(closed.code).toBe(503);
    } finally { vi.useRealTimers(); }
  });
  it('publishes only after records are installed and when they are removed', () => {
    const changed = vi.fn(), store = new CommandRequestStore(makeTmpDir('watch-store'), changed);
    const now = new Date().toISOString();
    const record = { id: 'cr_' + '1'.repeat(24), kind: 'command' as const, status: 'pending' as const,
      workspaceId: 'fixture', argv: ['/usr/bin/true'], cwd: '.', reason: 'test', createdAt: now, expiresAt: now };
    const fail = vi.spyOn(fs, 'fsyncSync').mockImplementation(() => { throw new Error('failed fsync'); });
    try { expect(() => store.create(record)).toThrow(); expect(changed).not.toHaveBeenCalled(); }
    finally { fail.mockRestore(); }
    store.create(record); expect(changed).toHaveBeenCalledTimes(1);
    store.remove(record.id); expect(changed).toHaveBeenCalledTimes(2);
  });
});
