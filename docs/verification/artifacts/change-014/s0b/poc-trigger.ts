import { installationRuntime } from './broker/daemon.js';
const runtime = installationRuntime();
if (!runtime) throw new Error('isolated broker unavailable');
const action = process.argv[2];
if (action !== 'change' && action !== 'disconnect') throw new Error('invalid POC action');
const response = await fetch(`http://127.0.0.1:${runtime.port}/admin/poc/${action}`, { method: 'POST', headers: { authorization: `Bearer ${runtime.adminToken}` } });
if (!response.ok) throw new Error('POC action failed');
process.stdout.write(JSON.stringify({ ok: true, action }) + '\n');
