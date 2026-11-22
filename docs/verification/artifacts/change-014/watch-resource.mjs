// Run from the worktree after `tsc -p tsconfig.json`. All fixture data is disposable.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { startBroker } from '../../../../dist/broker/server.js';

const work = path.resolve('work');
const createdWork = !fs.existsSync(work);
fs.mkdirSync(work, { recursive: true });
const root = fs.mkdtempSync(path.join(work, 'change-014-s1b-resource-'));
const state = path.join(root, 'state');
fs.mkdirSync(state);
process.env.C2C_STATE_DIR = state;
process.env.C2C_HOME = path.join(root, 'home');
let broker, child;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const idleSeconds = Math.max(16, Math.min(120, Number(process.env.C2C_WATCH_BENCH_SECONDS) || 16));
function hashTree(dir) {
  const hash = createHash('sha256');
  function visit(base) {
    for (const entry of fs.readdirSync(base, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const name = path.join(base, entry.name);
      if (entry.isDirectory()) visit(name);
      else if (entry.isFile()) { hash.update(path.relative(dir, name)); hash.update(fs.readFileSync(name)); }
    }
  }
  visit(dir); return hash.digest('hex');
}
function sample(pid) {
  const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
  const rss = Number(status.match(/^VmRSS:\s+(\d+)\s+kB$/m)?.[1]);
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const ticks = Number(fields[11]) + Number(fields[12]);
  if (!Number.isFinite(rss) || !Number.isFinite(ticks)) throw new Error('Cannot read process metrics');
  return { rss_kib: rss, cpu_ticks: ticks };
}
try {
  broker = await startBroker({ stateDir: state, port: 0, authStoreFile: path.join(state, 'auth.json') });
  const before = hashTree(state), start = performance.now();
  child = spawn(process.execPath, [path.resolve('dist/cli/index.js'), 'watch', '--json'], {
    env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk.toString(); });
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  const readyDeadline = performance.now() + 8000;
  while (!stdout.includes('\n') && performance.now() < readyDeadline && child.exitCode === null) await sleep(20);
  if (stdout !== '{"schema_version":1,"event":"ready"}\n') throw new Error('Watch did not become ready');
  const readyMs = performance.now() - start, samples = [sample(child.pid)];
  await sleep(idleSeconds * 500); samples.push(sample(child.pid));
  await sleep(idleSeconds * 500); samples.push(sample(child.pid)); // Includes broker heartbeats.
  if (stdout !== '{"schema_version":1,"event":"ready"}\n') throw new Error('Idle watch emitted data');
  const unchanged = before === hashTree(state);
  child.kill('SIGTERM');
  const outcome = await Promise.race([exited, sleep(5000).then(() => { throw new Error('Watch did not terminate'); })]);
  if (outcome.code !== 0 || !unchanged || stderr) throw new Error('Watch cleanup or read-only check failed');
  const tickRate = Number(spawnSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).stdout.trim());
  if (!Number.isFinite(tickRate) || tickRate <= 0) throw new Error('Cannot read clock tick rate');
  console.log(JSON.stringify({ ready_ms: Math.round(readyMs * 10) / 10, idle_seconds: idleSeconds, rss_kib: samples.map(s => s.rss_kib),
    idle_cpu_ms: Math.round((samples[2].cpu_ticks - samples[0].cpu_ticks) * 1000 / tickRate),
    heartbeat_survived: true, idle_events: 0, persisted_state_unchanged: unchanged, exit_code: outcome.code }));
} finally {
  if (child && child.exitCode === null) child.kill('SIGKILL');
  await broker?.close();
  fs.rmSync(root, { recursive: true, force: true });
  if (createdWork) try { fs.rmdirSync(work); } catch { /* Another task may have populated it. */ }
}
