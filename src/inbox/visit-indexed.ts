import fs from 'node:fs';

/** Small metadata reads run concurrently; at most two full-record fallbacks run at once. */
export async function visitIndexed<T>(directory: string, check: () => void, load: (id: string, fallback: <R>(read: () => Promise<R>) => Promise<R>) => Promise<T>, visit: (record: T) => void): Promise<void> {
  const dir = await fs.promises.opendir(directory);
  let active = 0;
  const waiters: Array<() => void> = [];
  const fallback = async <R>(read: () => Promise<R>): Promise<R> => {
    if (active >= 2) await new Promise<void>(resolve => waiters.push(resolve));
    else active++;
    try { check(); return await read(); }
    finally { const next = waiters.shift(); if (next) next(); else active--; }
  };
  try {
    let done = false;
    while (!done) {
      const ids: string[] = [];
      while (ids.length < 16) {
        check(); const entry = await dir.read(); check();
        if (!entry) { done = true; break; }
        if (entry.name.endsWith('.json')) ids.push(entry.name.slice(0, -5));
      }
      const results = await Promise.allSettled(ids.map(async id => { const record = await load(id, fallback); check(); visit(record); }));
      check();
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
      }
    }
  } finally { await dir.close(); }
}
