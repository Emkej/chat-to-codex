import type { Request, Response } from 'express';

const MAX_SUBSCRIBERS = 32;
const HEARTBEAT_MS = 15_000;
const READY = 'data: {"schema_version":1,"event":"ready"}\n\n';
const CHANGED = 'data: {"schema_version":1,"event":"changed"}\n\n';
const PROGRESS = 'data: {"schema_version":1,"event":"progress"}\n\n';
const OUTPUT = 'data: {"schema_version":1,"event":"output"}\n\n';

/** Bounded, ephemeral invalidations; the request stores remain authoritative. */
export class InboxEvents {
  private readonly subscribers = new Map<Response, { progress: boolean; liveOutput: boolean }>();
  private readonly listeners = new Set<() => void>();
  private closed = false;
  subscribe(req: Request, res: Response): void {
    if (this.closed || this.subscribers.size >= MAX_SUBSCRIBERS) { res.status(503).end(); return; }
    res.status(200).set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const liveOutput = req.query?.live_output === '1';
    this.subscribers.set(res, { progress: req.query?.progress === '1', liveOutput }); // Subscribe before ready.
    const heartbeat = setInterval(() => this.send(res, ': heartbeat\n\n'), HEARTBEAT_MS);
    heartbeat.unref();
    res.once('error', () => res.destroy());
    res.once('close', () => { clearInterval(heartbeat); this.subscribers.delete(res); });
    this.send(res, liveOutput ? 'data: {"schema_version":1,"event":"ready","live_output":true}\n\n' : READY);
  }
  changed(): void {
    if (this.closed) return;
    for (const res of this.subscribers.keys()) this.send(res, CHANGED);
    for (const listener of this.listeners) { try { listener(); } catch { /* Observers cannot block request writes. */ } }
  }
  progress(): void {
    if (this.closed) return;
    for (const [res, capabilities] of this.subscribers) this.send(res, capabilities.progress ? PROGRESS : CHANGED);
  }
  output(): void {
    if (this.closed) return;
    for (const [res, capabilities] of this.subscribers) if (capabilities.liveOutput) this.send(res, OUTPUT);
  }
  onChanged(listener: () => void): () => void {
    if (this.closed) return () => {};
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  close(): void {
    this.closed = true;
    for (const res of this.subscribers.keys()) res.end();
    this.subscribers.clear();
    this.listeners.clear();
  }
  private send(res: Response, frame: string): void {
    // Do not buffer an unbounded stream for a slow or disconnected client.
    try { if (!res.write(frame)) res.destroy(); } catch { res.destroy(); }
  }
}
