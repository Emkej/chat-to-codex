import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Command } from 'commander';
import { observedRuntime, verifyObservedRuntime } from './inbox-client.js';
import { adminFetch } from '../process/daemon.js';

// Fixed test data only: no caller-provided paths, patch contents or commands.
export async function createDesktopTestRequest(expectedInstallation: string): Promise<string> {
  if (!/^c2c_inst_[a-zA-Z0-9_-]{22}$/.test(expectedInstallation)) throw new Error('Invalid installation');
  const runtime = observedRuntime();
  if (runtime.workspaceId !== expectedInstallation) throw new Error('Installation changed');
  await verifyObservedRuntime(runtime, AbortSignal.timeout(5000));

  const root = path.join('/tmp', `c2c-desktop-test-${expectedInstallation}`);
  try { fs.mkdirSync(root, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error('Test workspace is not private');
  }
  const listing = await adminFetch<{workspaces: Array<{id: string; canonicalRoot: string}>}>(runtime, 'GET', '/admin/workspaces', 5000);
  let workspace = listing.workspaces.find(item => item.canonicalRoot === root);
  if (!workspace) {
    workspace = await adminFetch<{id: string; canonicalRoot: string}>(runtime, 'POST', '/admin/workspace', 5000, {root, displayName: 'C2C desktop test'});
  }
  if (workspace.canonicalRoot !== root) throw new Error('Unexpected test workspace');
  const name = `test-${randomBytes(8).toString('hex')}.txt`;
  const patch = `--- /dev/null\n+++ b/${name}\n@@ -0,0 +1 @@\n+This is a C2C desktop test request.\n`;
  const receipt = await adminFetch<{id: string; status: string}>(runtime, 'POST', '/admin/write-requests', 5000, {workspaceId: workspace.id, patch});
  if (!/^wr_[a-f0-9]{24}$/.test(receipt.id) || receipt.status !== 'pending') throw new Error('Invalid test request response');
  return receipt.id;
}

export function registerDesktopTestRequest(program: Command): void {
  program.command('desktop-test-request', { hidden: true }).requiredOption('--expected-installation <id>').requiredOption('--json')
    .action(async (options: { expectedInstallation: string }) => {
      try {
        const id = await createDesktopTestRequest(options.expectedInstallation);
        process.stdout.write(JSON.stringify({schema_version: 1, state: 'created', request_id: id}) + '\n');
      } catch {
        // A lost response after dispatch may still have created a request; never retry.
        process.stdout.write(JSON.stringify({schema_version: 1, state: 'unavailable'}) + '\n');
        process.exitCode = 1;
      }
    });
}
