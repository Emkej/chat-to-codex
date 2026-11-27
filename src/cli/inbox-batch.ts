import type { Command } from 'commander';
import { InboxError, readInbox } from './inbox-client.js';
import { terminalSafeJson } from '../terminal/escape.js';

type Receipt = { request: { request_id: string; status: string; expires_at?: string; inactive_verified_at?: string } };
export async function readBatch(ids: string[], installation: string, signal: AbortSignal, emit: (item: unknown) => void): Promise<void> {
  if (!/^c2c_inst_[a-zA-Z0-9_-]{22}$/.test(installation) || ids.length < 1 || ids.length > 100 || new Set(ids).size !== ids.length || ids.some(id => !/^(cr|ar)_[a-f0-9]{24}$/.test(id))) throw new InboxError('INBOX_INVALID_ARGUMENT', 'Invalid batch request.');
  // One read at a time leaves the desktop's other shared read slot available for interactive detail.
  for (const id of ids) {
    if (signal.aborted) throw new InboxError('INBOX_CANCELLED', 'Batch cancelled.');
    try {
      const result = await readInbox({id, statusOnly: id.startsWith('ar_'), expectedInstallation: installation, signal}) as Receipt;
      emit({schema_version: 1, id, status: result.request.status, ...(result.request.status === 'pending' ? {expires_at: result.request.expires_at} : {}),
        ...(result.request.status === 'unknown' && result.request.inactive_verified_at ? {inactive_verified_at: result.request.inactive_verified_at} : {})});
    } catch (error) {
      if (signal.aborted) throw error;
      emit({schema_version: 1, id, status: error instanceof InboxError && error.code === 'INBOX_NOT_FOUND' ? 'not_found' : 'unavailable'});
    }
  }
}

export function registerInboxBatchCommand(program: Command): void {
  program.command('inbox-batch', {hidden: true}).requiredOption('--expected-installation <id>').requiredOption('--ids <ids>').requiredOption('--json').action(async (options: {expectedInstallation: string; ids: string}) => {
    const controller = new AbortController(), cancel = () => controller.abort();
    process.once('SIGINT', cancel); process.once('SIGTERM', cancel);
    try {
      const ids: unknown = JSON.parse(options.ids);
      if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) throw new Error('Invalid IDs');
      await readBatch(ids, options.expectedInstallation, controller.signal, item => process.stdout.write(terminalSafeJson(item) + '\n'));
    } catch { process.exitCode = 1; }
    finally { process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel); }
  });
}
