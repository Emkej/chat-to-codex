import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { visitIndexed } from '../src/inbox/visit-indexed.js';
import { cleanup, makeTmpDir } from './helpers.js';

describe('indexed traversal', () => {
  it('bounds concurrent fallback reads and waits for all records', async () => {
    const root = makeTmpDir('index-parallel');
    for (let i = 0; i < 37; i++) fs.writeFileSync(path.join(root, `${i}.json`), '{}');
    let active = 0, peak = 0; const seen: string[] = [];
    try {
      await visitIndexed(root, () => {}, async id => {
        active++; peak = Math.max(peak, active);
        await new Promise(resolve => setTimeout(resolve, 2)); active--; return id;
      }, id => seen.push(id));
      expect(seen).toHaveLength(37); expect(peak).toBeGreaterThan(1); expect(peak).toBeLessThanOrEqual(16);
      expect(active).toBe(0);
    } finally {cleanup(root);}
  });
});
