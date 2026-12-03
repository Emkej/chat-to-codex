import type { Command } from 'commander';
import type { Writable } from 'node:stream';
import { observedRuntime, verifyObservedRuntime } from './inbox-client.js';

const CONNECT_TIMEOUT_MS = 5_000;
const IDLE_TIMEOUT_MS = 45_000;
const OUTPUT_TIMEOUT_MS = 5_000;
const MAX_FRAME_BYTES = 4096;
const MAX_CHUNK_BYTES = 65_536;
type WatchEvent = { schema_version: 1; event: 'ready' | 'changed' | 'progress' | 'output'; installation_id?: string; live_output?: true };

export class WatchError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
const invalid = () => new WatchError('WATCH_INVALID_STREAM', 'Broker sent an invalid watch stream.');

/** The SSE protocol is deliberately narrower than general-purpose event streams. */
export class WatchFrameParser {
  private buffer = '';
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });
  private ready = false;
  private frames = 0;
  private liveOutput = false;
  constructor(private readonly allowProgress = false, private readonly allowLiveOutput = false) {}
  get validFrames(): number { return this.frames; }

  push(chunk: Uint8Array): WatchEvent[] {
    if (chunk.byteLength > MAX_CHUNK_BYTES) throw invalid();
    try { this.buffer += this.decoder.decode(chunk, { stream: true }); } catch { throw invalid(); }
    const events: WatchEvent[] = [];
    for (;;) {
      const end = this.buffer.indexOf('\n\n');
      if (end < 0) break;
      const frame = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 2);
      if (Buffer.byteLength(frame) > MAX_FRAME_BYTES) throw invalid();
      if (frame === ': heartbeat') {
        if (!this.ready) throw invalid();
        this.frames++;
        continue;
      }
      if (!frame.startsWith('data: ')) throw invalid();
      let data: unknown;
      try { data = JSON.parse(frame.slice(6)); } catch { throw invalid(); }
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw invalid();
      const value = data as { schema_version?: unknown; event?: unknown; live_output?: unknown };
      const keys = Object.keys(data).sort().join(',');
      if (keys !== 'event,schema_version' && !(keys === 'event,live_output,schema_version' && !this.ready && this.allowLiveOutput && value.live_output === true)) throw invalid();
      if (value.schema_version !== 1 || (this.ready ? value.event !== 'changed' && !(this.allowProgress && value.event === 'progress') && !(this.liveOutput && value.event === 'output') : value.event !== 'ready')) throw invalid();
      if (!this.ready) this.liveOutput = value.live_output === true;
      this.ready = true;
      this.frames++;
      events.push({ schema_version: 1, event: value.event as WatchEvent['event'], ...(value.live_output === true ? { live_output: true } : {}) });
    }
    if (Buffer.byteLength(this.buffer) > MAX_FRAME_BYTES) throw invalid();
    return events;
  }

  finish(): void {
    try { this.buffer += this.decoder.decode(); } catch { throw invalid(); }
    if (this.buffer) throw invalid();
  }
}

async function writeEvent(output: Writable, event: WatchEvent, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new Error('cancelled');
  if (output.destroyed || output.writableEnded) throw new WatchError('WATCH_OUTPUT_FAILED', 'Watch output is unavailable.');
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error | null) => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal.removeEventListener('abort', abort);
      if (error) {
        // A write or destroy error can arrive later; retain the guard until close.
        output.once('close', () => output.removeListener('error', onError));
        output.destroy();
      } else output.removeListener('error', onError);
      if (error) reject(error); else resolve();
    };
    const abort = () => finish(new Error('cancelled'));
    const onError = () => finish(new WatchError('WATCH_OUTPUT_FAILED', 'Watch output is unavailable.'));
    const timer = setTimeout(() => finish(new WatchError('WATCH_OUTPUT_FAILED', 'Watch output exceeded its deadline.')), OUTPUT_TIMEOUT_MS);
    signal.addEventListener('abort', abort, { once: true }); output.on('error', onError);
    try { output.write(JSON.stringify(event) + '\n', error => error ? onError() : finish()); } catch { onError(); }
    if (signal.aborted) abort();
  });
}

/** One connection only: the Windows owner handles bounded, delayed reconnects. */
export async function watchInbox(options: { signal?: AbortSignal; output?: Writable; includeIdentity?: boolean; progress?: boolean; liveOutput?: boolean; expectedInstallation?: string; connectTimeoutMs?: number; idleTimeoutMs?: number } = {}): Promise<void> {
  const controller = new AbortController(), parent = options.signal;
  const cancel = () => controller.abort('cancelled');
  parent?.addEventListener('abort', cancel, { once: true }); if (parent?.aborted) cancel();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const timeout = (ms: number) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => controller.abort('timeout'), Math.max(1, ms));
  };
  try {
    if (controller.signal.aborted) return;
    timeout(Math.min(CONNECT_TIMEOUT_MS, options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS));
    const runtime = observedRuntime();
    if (options.expectedInstallation !== undefined && runtime.workspaceId !== options.expectedInstallation) throw new WatchError('WATCH_UNAVAILABLE', 'Selected installation does not match.');
    await verifyObservedRuntime(runtime, controller.signal);
    const query = new URLSearchParams();
    if (options.progress) query.set('progress', '1');
    if (options.liveOutput) query.set('live_output', '1');
    const response = await fetch(`http://127.0.0.1:${runtime.port}/admin/inbox-events${query.size ? `?${query}` : ''}`, {
      headers: { authorization: `Bearer ${runtime.adminToken}`, accept: 'text/event-stream' }, signal: controller.signal, redirect: 'error',
    });
    if (!response.ok || !response.body || !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
      throw new WatchError('WATCH_UNAVAILABLE', 'Broker watch is unavailable.');
    }
    reader = response.body.getReader();
    const parser = new WatchFrameParser(options.progress, options.liveOutput); let ready = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) { parser.finish(); throw new WatchError('WATCH_DISCONNECTED', 'Broker watch disconnected.'); }
      const previousFrames = parser.validFrames;
      const events = parser.push(value);
      for (const event of events) {
        await writeEvent(options.output ?? process.stdout, event.event === 'ready' && options.includeIdentity ? { ...event, installation_id: runtime.workspaceId } : event, controller.signal);
        if (event.event === 'ready') ready = true;
      }
      // Before ready the single connection deadline remains in force, even for partial bytes.
      if (ready && parser.validFrames > previousFrames) timeout(Math.min(IDLE_TIMEOUT_MS, options.idleTimeoutMs ?? IDLE_TIMEOUT_MS));
    }
  } catch (error) {
    if (parent?.aborted || controller.signal.reason === 'cancelled') return;
    if (controller.signal.reason === 'timeout') throw new WatchError('WATCH_TIMEOUT', 'Broker watch timed out.');
    if (error instanceof WatchError) throw error;
    throw new WatchError('WATCH_UNAVAILABLE', 'Broker watch is unavailable.');
  } finally {
    if (timer) clearTimeout(timer);
    controller.abort();
    await reader?.cancel().catch(() => {});
    reader?.releaseLock();
    parent?.removeEventListener('abort', cancel);
  }
}

export function registerWatchCommand(program: Command): void {
  program.command('watch').description('Stream invalidations from the running broker').option('--json', 'machine-readable event stream').option('--include-identity', 'include installation identity in ready').option('--progress', 'receive separate agent progress invalidations').option('--live-output', 'receive live command output invalidations').option('--expected-installation <id>', 'require the selected installation').action(async (options: { json?: boolean; includeIdentity?: boolean; progress?: boolean; liveOutput?: boolean; expectedInstallation?: string }) => {
    const controller = new AbortController(), cancel = () => controller.abort();
    let outputFailed = false;
    const outputError = () => { outputFailed = true; controller.abort('output'); };
    process.once('SIGINT', cancel); process.once('SIGTERM', cancel); process.stdout.on('error', outputError);
    try {
      if (!options.json) throw new WatchError('WATCH_INVALID_ARGUMENT', 'The watch command requires --json.');
      await watchInbox({ signal: controller.signal, includeIdentity: options.includeIdentity, progress: options.progress, liveOutput: options.liveOutput, expectedInstallation: options.expectedInstallation });
      if (outputFailed) throw new WatchError('WATCH_OUTPUT_FAILED', 'Watch output is unavailable.');
    } catch (error) {
      const e = error instanceof WatchError ? error : new WatchError('WATCH_UNAVAILABLE', 'Broker watch is unavailable.');
      process.stderr.write(`${e.code}: ${e.message}\n`); process.exitCode = 1;
    } finally { process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel); process.stdout.removeListener('error', outputError); }
  });
}
