// Run after `npm run build`: node docs/verification/artifacts/change-014/action-performance.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';
import { startBroker } from '../../../../dist/broker/server.js';
import { CommandRequestStore } from '../../../../dist/command-requests/store.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const scratchRoot = path.join(root, 'work');
fs.mkdirSync(scratchRoot, { recursive: true });
const scratch = fs.mkdtempSync(path.join(scratchRoot, 'action-performance-'));
const exec = promisify(execFile);
const scenarios = [{ history: 0, bytes: 0 }, { history: 30, bytes: 32768 }, { history: 300, bytes: 262144 }];
const results = [];
let broker;

try {
  for (const scenario of scenarios) {
    const dir = path.join(scratch, String(scenario.history));
    const state = path.join(dir, 'state');
    const workspace = path.join(dir, 'workspace');
    fs.mkdirSync(workspace, { recursive: true });
    broker = await startBroker({ stateDir: state, port: 0, authStoreFile: path.join(state, 'auth.json') });
    const workspaceId = broker.registry.register({ root: workspace }).id;
    const store = new CommandRequestStore(state);
    const now = Date.now();
    const record = (i) => ({ id: `cr_${i.toString(16).padStart(24, '0')}`, kind: 'command', status: 'pending',
      workspaceId, argv: ['/usr/bin/true'], cwd: '.', reason: 'synthetic benchmark',
      createdAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now + 3600000).toISOString() });
    const output = 'x'.repeat(scenario.bytes);
    for (let i = 0; i < scenario.history; i++) {
      store.create({ ...record(i), status: 'completed', startedAt: new Date(now - 900).toISOString(), resolvedAt: new Date(now - 800).toISOString(),
        result: { exitCode: 0, signal: null, stdout: output, stderr: output, stdoutTruncated: false, stderrTruncated: false, outputIncomplete: false } });
    }
    const pruneTimes = [];
    const service = broker.commandRequests;
    const prune = service.prune.bind(service);
    service.prune = async () => { const start = performance.now(); try { return await prune(); } finally { pruneTimes.push(performance.now() - start); } };
    for (const action of ['approve', 'reject']) {
      for (let run = 0; run < 3; run++) {
        const request = record(scenario.history + (action === 'approve' ? 0 : 3) + run);
        store.create(request);
        pruneTimes.length = 0;
        let last = performance.now(), maxInterval = 0;
        const timer = setInterval(() => { const now = performance.now(); maxInterval = Math.max(maxInterval, now - last); last = now; }, 10);
        try {
          const start = performance.now();
          const cli = await exec(process.execPath, [path.join(root, 'dist/cli/index.js'), action, request.id, '--json'],
            { env: { ...process.env, C2C_STATE_DIR: state }, timeout: 30000 });
          const cliMs = performance.now() - start;
          if (JSON.parse(cli.stdout).ok !== true) throw new Error('Action did not succeed');
          const deadline = Date.now() + 10000;
          let final;
          do {
            await new Promise(resolve => setTimeout(resolve, 10));
            final = service.get(request.id);
            if (Date.now() > deadline) throw new Error('Action did not settle');
          } while (final.status === 'running' || pruneTimes.length < 2);
          if (final.status !== (action === 'approve' ? 'completed' : 'rejected')) throw new Error(`Unexpected state ${final.status}`);
          results.push({ ...scenario, action, run: run + 1, cli_ms: +cliMs.toFixed(1), settled_ms: +(performance.now() - start).toFixed(1),
            max_timer_interval_ms: +maxInterval.toFixed(1), prune_ms: pruneTimes.map(n => +n.toFixed(1)) });
        } finally { clearInterval(timer); }
      }
    }
    await broker.close(); broker = undefined;
  }
  console.log(JSON.stringify({ node: process.version, timestamp: new Date().toISOString(), results }, null, 2));
} finally {
  await broker?.close();
  fs.rmSync(scratch, { recursive: true, force: true });
}
