// Run after `npm run build`: node docs/verification/artifacts/change-014/expiry-pruning-performance.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { CommandRequestService } from '../../../../dist/command-requests/service.js';
import { CommandRequestStore } from '../../../../dist/command-requests/store.js';
import { Workspace } from '../../../../dist/workspace/manager.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const scratchRoot = path.join(root, 'work');
fs.mkdirSync(scratchRoot, { recursive: true });
const scratch = fs.mkdtempSync(path.join(scratchRoot, 'expiry-pruning-performance-'));
const results = [];
try {
  for (let run = 1; run <= 3; run++) {
    const dir = path.join(scratch, String(run)), workspace = path.join(dir, 'workspace');
    fs.mkdirSync(workspace, { recursive: true });
    const store = new CommandRequestStore(path.join(dir, 'state'));
    let now = Date.now();
    const service = new CommandRequestService({ store, now: () => now,
      resolveTarget: () => ({ workspaceId: 'synthetic', workspace: new Workspace(workspace) }) });
    await service.initialize();
    const target = await service.create({ workspaceId: 'synthetic', argv: ['/usr/bin/true'], reason: 'benchmark' });
    for (let i = 0; i < 300; i++) store.create({ ...target, id: `cr_${i.toString(16).padStart(24, '0')}` });
    store.update({ ...target, expiresAt: new Date(now + 7200000).toISOString() });
    now += 3600000;
    let previous = performance.now(), maxInterval = 0, ticks = 0;
    const timer = setInterval(() => { const current = performance.now(); maxInterval = Math.max(maxInterval, current - previous); previous = current; ticks++; }, 10);
    try {
      const start = performance.now();
      const result = await service.reject(target.id);
      const actionMs = performance.now() - start;
      await new Promise(resolve => setTimeout(resolve, 20));
      if (result.status !== 'rejected' || store.list().filter(r => r.status === 'expired').length !== 300) throw new Error('Incorrect fixture outcome');
      results.push({ run, expired: 300, action_ms: +actionMs.toFixed(1), max_timer_interval_ms: +maxInterval.toFixed(1), ticks });
    } finally { clearInterval(timer); await service.close(); }
  }
  console.log(JSON.stringify({ node: process.version, timestamp: new Date().toISOString(), results }, null, 2));
} finally { fs.rmSync(scratch, { recursive: true, force: true }); }
