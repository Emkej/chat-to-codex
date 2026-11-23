import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { targetDirty } from '../src/agent-requests/target-status.js';
import { git, makeGitRepo, makeTmpDir } from './helpers.js';

describe('agent target status', () => {
  it('reports a dirty worktree without running the repository fsmonitor hook', async () => {
    const root = makeTmpDir('agent-target-status');
    makeGitRepo(root);
    const marker = path.join(root, 'monitor-ran');
    const hook = path.join(root, 'fsmonitor-test.sh');
    fs.writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`);
    fs.chmodSync(hook, 0o755);
    git(root, 'config', 'core.fsmonitor', hook);
    expect(await targetDirty(root)).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
  });
});
