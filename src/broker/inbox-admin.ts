import express, { type RequestHandler } from 'express';
import type { WriteRequestService } from '../write-requests/service.js';
import type { CommandRequestService } from '../command-requests/service.js';
import { COMMAND_ID } from '../command-requests/types.js';
import { WriteRequestError } from '../write-requests/types.js';

/** Local-only observation. Aborted clients cancel store traversal; no lifecycle writes. */
export function createInboxAdminRouter(writes: WriteRequestService, commands: CommandRequestService, guard: RequestHandler): express.Router {
  const router = express.Router();
  router.use(guard);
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
        return void res.json({ kind, request_id: r.id, status: r.status, workspace_id: r.workspaceId,
          ...(r.worktreeId ? { worktree_id: r.worktreeId } : {}), created_at: r.createdAt,
          ...(r.expiresAt ? { expires_at: r.expiresAt } : {}), ...(r.resolvedAt ? { resolved_at: r.resolvedAt } : {}),
          ...(r.resolutionCode ? { resolution_code: r.resolutionCode } : {}),
          files: r.files.map(f => ({ path: f.path, action: f.operation, additions: f.additions, deletions: f.deletions })),
          ...(r.patch !== undefined ? { diff: r.patch } : {}) });
      }
      if (kind === 'command' && COMMAND_ID.test(id)) {
        const r = await commands.observeRequest(id, options);
        return void res.json({ kind, request_id: r.id, status: r.status, workspace_id: r.workspaceId,
          ...(r.worktreeId ? { worktree_id: r.worktreeId } : {}), created_at: r.createdAt, expires_at: r.expiresAt,
          ...(r.resolvedAt ? { resolved_at: r.resolvedAt } : {}), ...(r.startedAt ? { started_at: r.startedAt } : {}),
          ...(r.resolutionCode ? { resolution_code: r.resolutionCode } : {}), argv: r.argv, cwd: r.cwd, reason: r.reason });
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
