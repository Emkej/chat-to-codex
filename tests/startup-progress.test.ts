import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { StartupProgressDeadline } from '../src/broker/startup-progress.js';

describe('broker startup progress deadline', () => {
  it('extends the default idle deadline only for valid timely progress', () => {
    const deadline = new StartupProgressDeadline(100, true, 0);
    deadline.observe('unrelated', 80);
    expect(deadline.remaining(90)).toBe(10);
    deadline.observe('c2c-startup-progress-v1', 90);
    expect(deadline.remaining(110)).toBe(80);
    deadline.observe('c2c-startup-progress-v1', 190);
    expect(deadline.remaining(190)).toBe(0);
    deadline.observe('c2c-startup-progress-v1', 200);
    expect(deadline.remaining(200)).toBe(0);
  });
  it('preserves an explicit absolute timeout even when progress arrives', () => {
    const deadline = new StartupProgressDeadline(100, false, 0);
    deadline.observe('c2c-startup-progress-v1', 90);
    expect(deadline.remaining(100)).toBe(0);
  });
  it('uses a real IPC channel and keeps the child alive after the parent disconnects', async () => {
    const modulePath = new URL('../src/broker/startup-progress.ts', import.meta.url).href;
    const script = `import {createStartupProgressReporter} from ${JSON.stringify(modulePath)};
      const progress = createStartupProgressReporter(); progress();
      setTimeout(() => { progress(); process.stdout.write('alive'); }, 300);`;
    const child = spawn(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', script], {
      stdio:['ignore','pipe','pipe','ipc'], env:{...process.env,C2C_BROKER_STARTUP_PROGRESS:'1'},
    });
    let output = '', received = false;
    child.stdout!.setEncoding('utf8'); child.stdout!.on('data', chunk => {output += chunk;});
    child.on('message', message => {if (message === 'c2c-startup-progress-v1') {received = true; child.disconnect();}});
    const exit = await new Promise<number | null>((resolve, reject) => {child.once('error', reject); child.once('exit', resolve);});
    expect(received).toBe(true); expect(exit).toBe(0); expect(output).toBe('alive');
  }, 5000);
});
