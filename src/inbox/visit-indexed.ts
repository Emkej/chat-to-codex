import fs from 'node:fs';

/** Bound concurrent reads, including source fallbacks, and publish in directory order. */
export async function visitIndexed<T>(directory: string, check: () => void, load: (id: string) => Promise<T>, visit: (record: T) => void): Promise<void> {
  const dir = await fs.promises.opendir(directory);
  try {
    let done = false;
    while (!done) {
      const ids: string[] = [];
      while (ids.length < 16) {
        check(); const entry = await dir.read(); check();
        if (!entry) { done = true; break; }
        if (entry.name.endsWith('.json')) ids.push(entry.name.slice(0, -5));
      }
      const results = await Promise.allSettled(ids.map(load));
      check();
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
        visit(result.value);
      }
    }
  } finally { await dir.close(); }
}
