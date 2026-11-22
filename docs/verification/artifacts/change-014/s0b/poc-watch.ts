import type { Command } from 'commander';
import { installationRuntime } from '../broker/daemon.js';
import { getStateDir } from '../config/paths.js';
import { loadInstallationIfExists } from '../workspaces/installation.js';
import { SERVICE_NAME } from '../version.js';
import path from 'node:path';

/** S0b-only minimal NDJSON invalidation adapter. */
export function registerPocWatch(program: Command): void {
  program.command('watch').requiredOption('--json').action(async () => {
    const controller = new AbortController(), stop = () => controller.abort();
    const duration = Number(process.env.C2C_POC_DURATION_MS);
    const timer = Number.isFinite(duration) && duration > 0 ? setTimeout(stop, duration) : undefined;
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
    try {
      if (!controller.signal.aborted) {
        const runtime = installationRuntime();
        const identity = loadInstallationIfExists(getStateDir());
        if (!runtime || !identity || runtime.workspaceId !== identity.installationId || path.resolve(runtime.workspaceRoot) !== path.resolve(getStateDir()) || runtime.service !== SERVICE_NAME) {
          process.stderr.write('watch unavailable\n'); process.exitCode = 1; return;
        }
        try {
          const opts = { headers: { authorization: `Bearer ${runtime.adminToken}` }, signal: controller.signal };
          const info = await fetch(`http://127.0.0.1:${runtime.port}/admin/info`, opts).then(r => r.json()) as { service: string; installationId: string; pid: number; port: number; startedAt: string };
          if (info.service !== SERVICE_NAME || info.installationId !== runtime.workspaceId || info.pid !== runtime.pid || info.port !== runtime.port || info.startedAt !== runtime.startedAt) throw new Error('identity mismatch');
          const response = await fetch(`http://127.0.0.1:${runtime.port}/admin/poc/events`, opts);
          if (!response.ok || !response.body) throw new Error('stream unavailable');
          const reader = response.body.getReader(), decoder = new TextDecoder(); let buffer = '';
          try {
            for (;;) {
              const { done, value } = await reader.read(); if (done) break;
              buffer += decoder.decode(value, { stream: true });
              if (buffer.length > 4096) throw new Error('oversize event');
              let end: number;
              while ((end = buffer.indexOf('\n\n')) >= 0) {
                const block = buffer.slice(0, end); buffer = buffer.slice(end + 2);
                if (!block.startsWith('data: ')) throw new Error('invalid event');
                const event = JSON.parse(block.slice(6));
                if (event.schema_version !== 1 || !['ready', 'changed'].includes(event.event) || Object.keys(event).length !== 2) throw new Error('invalid event');
                process.stdout.write(JSON.stringify(event) + '\n');
              }
            }
          } finally { await reader.cancel().catch(() => {}); }
          if (!controller.signal.aborted) throw new Error('stream disconnected');
        } catch { if (!controller.signal.aborted) { process.stderr.write('watch unavailable\n'); process.exitCode = 1; } }
      }
    } finally { if (timer) clearTimeout(timer); process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
  });
}
