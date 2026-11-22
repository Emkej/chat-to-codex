// Isolated broker and request records. Run from the CHANGE-014 worktree on WSL.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { startBroker } from '../../../../dist/broker/server.js';
import { CommandRequestStore } from '../../../../dist/command-requests/store.js';

const root = fs.mkdtempSync(path.resolve('work/s2b-benchmark-'));
const state = path.join(root, 'state'); fs.mkdirSync(state);
process.env.C2C_STATE_DIR = state; process.env.C2C_HOME = path.join(root, 'home');
const entry = path.resolve('dist/cli/index.js');
const wsl = '/mnt/c/Windows/System32/wsl.exe';
const date = new Date().toISOString(), expires = new Date(Date.now() + 3600000).toISOString();
const id = n => `cr_${n.toString(16).padStart(24, '0')}`;
let broker, timer, peakCli = 0, peakRss = 0, maxWorkers = 0, workers = 0, completedAt = 0, observedAt = 0;
const cpu = new Map();
function sample() {
  let running = 0, rss = 0;
  for (const pid of fs.readdirSync('/proc').filter(x => /^\d+$/.test(x))) {
    try {
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      if (fs.readlinkSync(`/proc/${pid}/exe`) !== process.execPath || !cmd.includes(entry) || !cmd.includes('inbox')) continue;
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const ticks = Number(f[11]) + Number(f[12]);
      cpu.set(pid, Math.max(cpu.get(pid) ?? 0, ticks));
      rss += Number(fs.readFileSync(`/proc/${pid}/status`, 'utf8').match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0);
      running++;
    } catch { /* Processes can exit while sampling. */ }
  }
  peakCli = Math.max(peakCli, running); peakRss = Math.max(peakRss, rss);
}
function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(wsl, args, {stdio: ['ignore', 'pipe', 'pipe']});
    const out = [], err = []; let size = 0;
    const timer = setTimeout(() => { child.kill(); reject(Error('process timeout')); }, 15000);
    child.stdout.on('data', b => { size += b.length; if (size > 8 * 1024 * 1024) child.kill(); else out.push(b); });
    child.stderr.on('data', b => err.push(b));
    child.on('error', reject);
    child.on('close', code => { clearTimeout(timer); if (code !== 0) reject(Error(`exit ${code}: ${Buffer.concat(err).toString().slice(0, 256)}`)); else resolve(Buffer.concat(out)); });
  });
}
async function read(n) {
  const raw = await run(['--list', '--running', '--quiet']);
  const listing = raw.includes(0) ? raw.toString('utf16le') : raw.toString('utf8');
  if (!listing.split(/\r?\n/).some(x => x.trim() === 'Ubuntu')) throw Error('Ubuntu not confirmed running');
  const out = await run(['-d', 'Ubuntu', '--exec', '/usr/bin/env', `C2C_STATE_DIR=${state}`, `C2C_HOME=${process.env.C2C_HOME}`, process.execPath, entry, 'inbox', '--id', id(n), '--json']);
  const result = JSON.parse(out.toString());
  if (result.schema_version !== 1 || result.request?.request_id !== id(n) || result.request.status !== (n === 99 ? 'completed' : 'pending')) throw Error('Unexpected receipt');
  if (n === 99) observedAt = performance.now();
}
try {
  broker = await startBroker({stateDir: state, port: 0, authStoreFile: path.join(state, 'auth.json')});
  const store = new CommandRequestStore(state);
  for (let n = 0; n < 100; n++) store.create({id: id(n), kind:'command', status:'pending', workspaceId:'synthetic', argv:['/usr/bin/true'], cwd:'.', reason:'isolated benchmark', createdAt:date, expiresAt:expires});
  completedAt = performance.now();
  store.update({...store.get(id(99)), status:'completed', startedAt:date, resolvedAt:new Date().toISOString(), result:{exitCode:0,signal:null,stdout:'',stderr:'',stdoutTruncated:false,stderrTruncated:false,outputIncomplete:false}});
  timer = setInterval(sample, 25); const begin = performance.now();
  async function worker(n) { workers++; maxWorkers = Math.max(maxWorkers, workers); try { await read(n); } finally { workers--; } }
  for (let n = 0; n < 100; n += 2) await Promise.all([worker(n), worker(n + 1)]);
  const elapsed = performance.now() - begin; clearInterval(timer); sample();
  console.log(JSON.stringify({ids:100, elapsed_ms:Math.round(elapsed), synthetic_completion_to_observation_ms:Math.round(observedAt-completedAt), max_workers:maxWorkers, sampled_peak_cli:peakCli, sampled_peak_cli_rss_kib:peakRss, sampled_cli_cpu_ticks:[...cpu.values()].reduce((a,b)=>a+b,0), note:'CPU ticks are sampled lower bounds; /proc clock rate from getconf CLK_TCK. Includes WSL probe before each CLI dispatch. One synthetic record was marked completed before the pass; no command was executed.'}, null, 2));
} finally {
  clearInterval(timer); await broker?.close(); fs.rmSync(root, {recursive:true, force:true});
}
