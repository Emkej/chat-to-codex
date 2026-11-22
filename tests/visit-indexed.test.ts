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
  it('limits full-record fallbacks separately and releases them before the batch finishes', async () => {
    const root = makeTmpDir('index-fallback-parallel');
    for (let i = 0; i < 32; i++) fs.writeFileSync(path.join(root, `${i}.json`), '{}');
    let active = 0, peak = 0, visited = 0, firstVisitAt = -1, started = 0;
    try {
      await visitIndexed(root, () => {}, async (id, fallback) => fallback(async () => {
        started++; active++; peak = Math.max(peak, active);
        await new Promise(resolve => setTimeout(resolve, 2)); active--; return id;
      }), () => { if (!visited) firstVisitAt = started; visited++; });
      expect(peak).toBeLessThanOrEqual(2); expect(peak).toBeGreaterThan(1);
      expect(firstVisitAt).toBeLessThan(16); expect(visited).toBe(32); expect(active).toBe(0);
    } finally {cleanup(root);}
  });
  it('waits for queued fallbacks to settle after cancellation', async () => {
    const root = makeTmpDir('index-fallback-cancel');
    for (let i = 0; i < 16; i++) fs.writeFileSync(path.join(root, `${i}.json`), '{}');
    let cancelled = false, active = 0;
    const check = () => { if (cancelled) throw new Error('cancelled'); };
    try {
      await expect(visitIndexed(root, check, async (id, fallback) => fallback(async () => {
        active++; await new Promise(resolve => setTimeout(resolve, 2)); active--;
        cancelled = true; return id;
      }), () => {})).rejects.toThrow('cancelled');
      expect(active).toBe(0);
    } finally {cleanup(root);}
  });
});
