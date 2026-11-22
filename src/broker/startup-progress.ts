/** Private IPC signal: emitted only after actual startup recovery work completes. */
const MESSAGE = 'c2c-startup-progress-v1';
const INTERVAL_MS = 250;

export function createStartupProgressReporter(): (() => void) | undefined {
  if (process.env.C2C_BROKER_STARTUP_PROGRESS !== '1') return undefined;
  delete process.env.C2C_BROKER_STARTUP_PROGRESS;
  if (!process.send) return undefined;
  let lastSent = -Infinity;
  return () => {
    const now = performance.now();
    if (now - lastSent < INTERVAL_MS || !process.connected) return;
    lastSent = now;
    try { process.send?.(MESSAGE, () => {}); } catch { /* Parent may have cancelled its wait. */ }
  };
}

export class StartupProgressDeadline {
  private deadline: number;
  constructor(private readonly timeoutMs: number, private readonly extendOnProgress: boolean, now: number) {
    this.deadline = now + timeoutMs;
  }
  observe(message: unknown, now: number): void {
    if (this.extendOnProgress && message === MESSAGE && now < this.deadline) this.deadline = now + this.timeoutMs;
  }
  remaining(now: number): number { return Math.max(0, this.deadline - now); }
}
