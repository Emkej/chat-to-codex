import express, { type RequestHandler } from 'express';
import type { WriteRequestService } from '../write-requests/service.js';
import type { CommandRequestService } from '../command-requests/service.js';
import { COMMAND_ID } from '../command-requests/types.js';
import { WriteRequestError } from '../write-requests/types.js';
import { commandDetail, patchDetail } from '../inbox/details.js';
import { historyDetail, historyPage, HISTORY_RETENTION_MS } from '../inbox/history.js';
import { WriteReadBudget } from '../write-requests/read-budget.js';

/** Local-only observation. Aborted clients cancel store traversal; no lifecycle writes. */
export function createInboxAdminRouter(writes: WriteRequestService, commands: CommandRequestService, guard: RequestHandler): express.Router {
  const router = express.Router();
  router.use(guard);
  router.get(['/history', '/history/:kind/:id'], async (req, res) => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    req.once('aborted', abort); res.once('close', abort);
    let budget: WriteReadBudget | undefined;
    try {
      const deadline = Number(req.query.deadline), at = Number(req.query.at), now = Date.now();
      if (!Number.isFinite(deadline) || deadline <= now || deadline > now + 5000 || !Number.isSafeInteger(at) || at > now || at < now - 5000) throw new Error('Invalid observation time');
      budget = new WriteReadBudget(controller.signal, deadline - now);
      const { kind, id } = req.params;
      if (id !== undefined) {
        if ((kind !== 'patch' && kind !== 'command') || typeof id !== 'string' || !(kind === 'patch' ? /^wr_[a-f0-9]{24}$/.test(id) : COMMAND_ID.test(id))) throw new Error('Invalid request');
        const selector = kind === 'patch' ? 'diff' : 'output';
        if (Object.keys(req.query).some(k => !['deadline', 'at', selector].includes(k)) || (req.query[selector] !== undefined && req.query[selector] !== 'true')) throw new Error('Invalid selector');
        const detail = await historyDetail(writes, commands, kind, id, req.query[selector] === 'true', budget, Date.now());
        const serialized = JSON.stringify(detail);
        budget.check();
        if (detail.status !== 'running' && (!detail.resolved_at || Date.parse(detail.resolved_at) + HISTORY_RETENTION_MS <= Date.now())) throw new Error('History record unavailable');
        return void res.type('json').send(serialized);
      }
      const { type, workspace, failures, limit, cursor } = req.query;
      if (Object.keys(req.query).some(k => !['deadline', 'at', 'type', 'workspace', 'failures', 'limit', 'cursor'].includes(k)) ||
        (type !== undefined && type !== 'patch' && type !== 'command') || (workspace !== undefined && typeof workspace !== 'string') ||
        (failures !== undefined && failures !== 'true') || typeof limit !== 'string' || !/^[1-9]\d{0,2}$/.test(limit) ||
        (cursor !== undefined && typeof cursor !== 'string')) throw new Error('Invalid history filters');
      return void res.json(await historyPage(writes, commands, { kind: type, workspace, failures: failures === 'true', limit: Number(limit), cursor }, budget, Date.now()));
    } catch {
      if (!res.headersSent && !res.destroyed) res.status(503).json({ error: 'HISTORY_UNAVAILABLE', message: 'History observation failed or was incomplete.' });
    } finally { budget?.close(); req.removeListener('aborted', abort); res.removeListener('close', abort); }
  });
  router.get(['/:kind', '/:kind/:id'], async (req, res) => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    req.once('aborted', abort); res.once('close', abort);
    try {
      const deadline = Number(req.query.deadline);
      if (!Number.isFinite(deadline) || deadline <= Date.now() || deadline > Date.now() + 5000) throw new Error('Invalid or expired deadline');
      const at = Number(req.query.at);
      if (!Number.isSafeInteger(at) || at > Date.now() || at < Date.now() - 5000) throw new Error('Invalid observation timestamp');
      const options = { signal: controller.signal, timeoutMs: deadline - Date.now(), at };
      const { kind, id } = req.params;
      if (typeof kind !== 'string' || (id !== undefined && typeof id !== 'string')) throw new Error('Invalid request path');
      const diff = req.query.diff;
      if ((diff !== undefined && diff !== 'true') || (diff && (!id || kind !== 'patch'))) throw new Error('Invalid diff selector');
      if (!id) {
        if (kind === 'patch') return void res.json(await writes.observeInbox(options));
        if (kind === 'command') return void res.json(await commands.observeInbox(options));
        throw new Error('Invalid request kind');
      }
      if (kind === 'patch' && /^wr_[a-f0-9]{24}$/.test(id)) {
        const r = await writes.observeRequest(id, undefined, diff === 'true', options);
        if (diff === 'true' && r.status !== 'pending') throw new WriteRequestError('WRITE_REQUEST_NOT_PENDING', 'Write request is no longer pending.');
        return void res.json(patchDetail(r));
      }
      if (kind === 'command' && COMMAND_ID.test(id)) {
        const r = await commands.observeRequest(id, options);
        return void res.json(commandDetail(r));
      }
      throw new Error('Invalid request id');
    } catch (error) {
      const code = (error as { code?: string }).code;
      const mapped = Date.now() >= Number(req.query.deadline) || code === 'WRITE_READ_UNAVAILABLE' ? 'INBOX_TIMEOUT' :
        code === 'COMMAND_REQUEST_NOT_FOUND' || code === 'WRITE_REQUEST_NOT_FOUND' || code === 'COMMAND_RESULT_UNAVAILABLE' ? 'INBOX_NOT_FOUND' :
        code === 'WRITE_REQUEST_NOT_PENDING' ? 'INBOX_NOT_PENDING' : 'INBOX_UNAVAILABLE';
      if (!res.headersSent && !res.destroyed) res.status(503).json({ error: mapped, message: 'Inbox observation failed or was incomplete.' });
    } finally { req.removeListener('aborted', abort); res.removeListener('close', abort); }
  });
  return router;
}
