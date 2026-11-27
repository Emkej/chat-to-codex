import type { Command } from 'commander';
import { z } from 'zod';
import { boundedFetch, observedRuntime, verifyObservedRuntime } from './inbox-client.js';
import { terminalSafeJson } from '../terminal/escape.js';

const cursor = z.string().regex(/^[a-f0-9]{32}-[0-9]{1,15}$/);
const response = z.object({ reset: z.boolean(), cursor, more: z.boolean(), rows: z.array(z.object({
  id: z.string().regex(/^ar_[a-f0-9]{24}$/), status: z.enum(['starting','running','unknown','completed','failed','interrupted']), inactive: z.boolean(), cursor,
}).strict()).max(100) }).strict();

export function registerAgentChangesCommand(program: Command): void {
  program.command('agent-changes', { hidden: true }).requiredOption('--expected-installation <id>').option('--cursor <cursor>').requiredOption('--json').action(async (options: { expectedInstallation: string; cursor?: string }) => {
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 5000);
    try {
      if (options.cursor) cursor.parse(options.cursor);
      const runtime = observedRuntime();
      if (runtime.workspaceId !== options.expectedInstallation || !await verifyObservedRuntime(runtime, controller.signal)) throw new Error('Installation unavailable');
      const query = options.cursor ? `?${new URLSearchParams({ cursor: options.cursor })}` : '';
      const data = response.parse(await boundedFetch(runtime, `/admin/inbox/agent-changes${query}`, controller.signal));
      if ((!data.reset && data.rows.length > 25) || (data.reset && data.more) || data.rows.some(row => row.inactive && row.status !== 'unknown')) throw new Error('Invalid changes');
      process.stdout.write(terminalSafeJson({ schema_version: 1, ...data }) + '\n');
    } catch { process.exitCode = 1; }
    finally { clearTimeout(timer); controller.abort(); }
  });
}
