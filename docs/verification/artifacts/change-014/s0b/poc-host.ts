import { startBroker } from './broker/server.js';
const stateDir = process.env.C2C_STATE_DIR!, root = process.env.C2C_POC_TARGET!;
const broker = await startBroker({ stateDir, port: 0, authStoreFile: `${stateDir}/auth.json` });
broker.registry.register({ root, displayName: 'S0b synthetic' });
process.stdout.write(JSON.stringify({ ready: true, pid: process.pid, port: broker.port }) + '\n');
const stop = async () => { await broker.close(); process.exit(0); };
process.once('SIGINT', stop); process.once('SIGTERM', stop);
