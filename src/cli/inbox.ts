import type { Command } from 'commander';
import { terminalSafeJson } from '../terminal/escape.js';
import { InboxError, readInbox, unavailable } from './inbox-client.js';
import { readHistory } from './history.js';

// Preserve the reader export while keeping its implementation outside command registration.
export { readInbox };

export function registerInboxCommand(program: Command): void {
  program.command('inbox').description('Read the global inbox from the running broker').option('--id <request-id>', 'inspect one request').option('--diff', 'include a patch diff').option('--history', 'read local request history').option('--output', 'include retained command output').option('--live-output', 'include running command output').option('--kind <kind>', 'filter history by kind').option('--workspace <id>', 'filter history by workspace').option('--failures', 'filter history to failures').option('--limit <count>', 'history page size').option('--cursor <cursor>', 'history page cursor').option('--expected-installation <id>', 'require the selected installation').option('--include-agent-coverage', 'include agent inbox coverage').option('--json', 'machine-readable output').action(async (options: { id?: string; diff?: boolean; history?: boolean; output?: boolean; liveOutput?: boolean; kind?: string; workspace?: string; failures?: boolean; limit?: string; cursor?: string; expectedInstallation?: string; includeAgentCoverage?: boolean; json?: boolean }) => {
    const controller = new AbortController(), cancel = () => controller.abort();
    process.once('SIGINT', cancel); process.once('SIGTERM', cancel);
    try {
      if (!options.json) throw new InboxError('INBOX_INVALID_ARGUMENT', 'The inbox command requires --json.');
      if (options.includeAgentCoverage && (options.history || options.id)) throw new InboxError('INBOX_INVALID_ARGUMENT', 'Agent coverage requires an inbox snapshot.');
      if (!options.history && (options.output || options.liveOutput || options.kind || options.workspace || options.failures || options.limit || options.cursor)) throw new InboxError('INBOX_INVALID_ARGUMENT', 'History options require --history.');
      const result = options.history ? await readHistory({ ...options, signal: controller.signal }) : await readInbox({ ...options, signal: controller.signal, serialize: true });
      process.stdout.write(String(result) + '\n');
    } catch (error) {
      const e = error instanceof InboxError ? error : unavailable();
      process.stdout.write(terminalSafeJson({ schema_version: 1, state: 'unavailable', error: e.code, message: e.message }) + '\n');
      process.exitCode = 1;
    } finally { process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel); }
  });
}
