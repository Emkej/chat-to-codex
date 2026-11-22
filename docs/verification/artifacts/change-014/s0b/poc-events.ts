import express, { type RequestHandler, type Response } from 'express';
import type { CommandRequestService } from '../command-requests/service.js';

/** S0b-only instrumentation: never shipped. */
export function pocEvents(guard: RequestHandler, command: () => CommandRequestService, workspace: () => string): express.Router {
  const router = express.Router(), subscribers = new Set<Response>();
  router.use(guard);
  router.get('/events', (_req, res) => {
    if (subscribers.size >= 8) return void res.status(503).end();
    res.status(200).set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    subscribers.add(res); // Registration precedes ready.
    res.on('close', () => subscribers.delete(res));
    res.write('data: {"schema_version":1,"event":"ready"}\n\n');
  });
  router.post('/change', async (_req, res) => {
    await command().create({ workspaceId: workspace(), argv: ['/usr/bin/true'], cwd: '.', reason: 'isolated transport benchmark' });
    for (const subscriber of subscribers) {
      if (!subscriber.write('data: {"schema_version":1,"event":"changed"}\n\n')) subscriber.destroy();
    }
    res.json({ ok: true });
  });
  router.post('/disconnect', (_req, res) => {
    for (const subscriber of subscribers) subscriber.end();
    subscribers.clear(); res.json({ ok: true });
  });
  return router;
}
