import { execFile } from 'node:child_process';

/** A detail read may report Git dirtiness; proposal creation never starts a process. */
export function targetDirty(root: string, signal?: AbortSignal): Promise<boolean | null> {
  return new Promise(resolve => {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'C', GIT_OPTIONAL_LOCKS: '0' };
    execFile('git', ['-c', 'core.fsmonitor=false', 'status', '--porcelain', '--untracked-files=normal', '--', '.'],
      { cwd: root, env, timeout: 2000, maxBuffer: 1024 * 1024, signal }, (error, stdout) => resolve(error ? null : stdout.length > 0));
  });
}
