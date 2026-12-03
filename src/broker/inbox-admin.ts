import express, { type RequestHandler } from 'express';
import type { WriteRequestService } from '../write-requests/service.js';
import type { CommandRequestService } from '../command-requests/service.js';
import { COMMAND_ID } from '../command-requests/types.js';
import { WriteRequestError } from '../write-requests/types.js';
import { commandDetail, patchDetail } from '../inbox/details.js';
import { historyDetail, historyPage, HISTORY_RETENTION_MS } from '../inbox/history.js';
import { WriteReadBudget } from '../write-requests/read-budget.js';
import type { AgentRequestService } from '../agent-requests/service.js';
import { AGENT_ID } from '../agent-requests/store.js';
import { localAgentDetail } from '../agent-requests/receipt.js';
import { addInboxItem, agentInboxItem, emptyInboxPage } from '../inbox/contract.js';
import { historyWithAgents } from '../inbox/agent-history.js';
import type { AgentReviewTokens } from '../agent-requests/review.js';
import { targetDirty } from '../agent-requests/target-status.js';

/** Local-only observation. Aborted clients cancel store traversal; no lifecycle writes. */
export function createInboxAdminRouter(writes: WriteRequestService, commands: CommandRequestService, guard: RequestHandler, agents?: AgentRequestService, reviews?: AgentReviewTokens): express.Router {
  const router = express.Router();
  router.use(guard);
  router.get('/agent-changes', (req, res) => {
    try {
      if (!agents || Object.keys(req.query).some(k => k !== 'cursor') || (req.query.cursor !== undefined && typeof req.query.cursor !== 'string')) throw new Error('Invalid cursor');
      res.json(agents.changes(req.query.cursor as string | undefined));
    } catch { res.status(503).json({ error: 'INBOX_UNAVAILABLE' }); }
  });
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
        if (kind === 'agent' && agents && typeof id === 'string' && AGENT_ID.test(id)) {
          if (Object.keys(req.query).some(k => !['deadline', 'at'].includes(k))) throw new Error('Invalid selector');
          const record = agents.get(id);
          if (record.status === 'pending') throw new Error('Not historical');
          budget.check();
          return void res.json(localAgentDetail(record, undefined, undefined, agents.nativeObservation(id), agents.progress(id)));
        }
        if ((kind !== 'patch' && kind !== 'command') || typeof id !== 'string' || !(kind === 'patch' ? /^wr_[a-f0-9]{24}$/.test(id) : COMMAND_ID.test(id))) throw new Error('Invalid request');
        const selector = kind === 'patch' ? 'diff' : 'output';
        if (Object.keys(req.query).some(k => !['deadline', 'at', selector, ...(kind === 'command' ? ['live_output'] : [])].includes(k)) || (req.query[selector] !== undefined && req.query[selector] !== 'true') || (req.query.live_output !== undefined && req.query.live_output !== 'true')) throw new Error('Invalid selector');
        const detail = await historyDetail(writes, commands, kind, id, req.query[selector] === 'true', budget, Date.now());
        const snapshot = kind === 'command' && detail.status === 'running' && req.query.live_output === 'true' ? commands.liveOutput(id) : undefined;
        const live = kind === 'command' && detail.status === 'running' && req.query.live_output === 'true'
          ? { live_output: snapshot ? { state: 'available', stdout: snapshot.stdout.text, stderr: snapshot.stderr.text,
              stdout_truncated: snapshot.stdout.truncated, stderr_truncated: snapshot.stderr.truncated,
              stdout_response_truncated: snapshot.stdout.responseTruncated, stderr_response_truncated: snapshot.stderr.responseTruncated } : { state: 'unavailable' } } : {};
        const serialized = JSON.stringify({ ...detail, ...live });
        budget.check();
        if (detail.status !== 'running' && (!detail.resolved_at || Date.parse(detail.resolved_at) + HISTORY_RETENTION_MS <= Date.now())) throw new Error('History record unavailable');
        return void res.type('json').send(serialized);
      }
      const { type, workspace, failures, limit, cursor } = req.query;
      if (Object.keys(req.query).some(k => !['deadline', 'at', 'type', 'workspace', 'failures', 'limit', 'cursor'].includes(k)) ||
        (type !== undefined && type !== 'patch' && type !== 'command' && !(agents && type === 'agent')) || (workspace !== undefined && typeof workspace !== 'string') ||
        (failures !== undefined && failures !== 'true') || typeof limit !== 'string' || !/^[1-9]\d{0,2}$/.test(limit) ||
        (cursor !== undefined && typeof cursor !== 'string')) throw new Error('Invalid history filters');
      const options = { kind: type as 'patch' | 'command' | 'agent' | undefined, workspace, failures: failures === 'true', limit: Number(limit), cursor };
      return void res.json(agents ? await historyWithAgents(writes, commands, agents, options, budget, Date.now()) : await historyPage(writes, commands, options as Parameters<typeof historyPage>[2], budget, Date.now()));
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
        if (kind === 'agent' && agents) {
          const page = emptyInboxPage();
          for (const record of agents.list()) {
            if (Date.now() >= deadline || controller.signal.aborted) throw new Error('Observation deadline');
            if (record.status === 'pending' && Date.parse(record.expiresAt) > at) addInboxItem(page, agentInboxItem(record));
          }
          return void res.json(page);
        }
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
      if (kind === 'agent' && agents && reviews && AGENT_ID.test(id)) {
        if (req.query.status === 'true') {
          if (Object.keys(req.query).some(key => !['deadline', 'at', 'status'].includes(key))) throw new Error('Invalid selector');
          const record = agents.status(id);
          return void res.json({ kind: 'agent', request_id: record.id, status: record.status, expires_at: record.expiresAt,
            ...(record.inactiveVerifiedAt ? { inactive_verified_at: record.inactiveVerifiedAt } : {}) });
        }
        if (req.query.status !== undefined) throw new Error('Invalid selector');
        const first = agents.get(id), dirty = first.status === 'pending' ? await targetDirty(first.targetRoot, controller.signal) : undefined;
        if (Date.now() >= deadline || controller.signal.aborted) throw new Error('Observation deadline');
        const record = agents.get(id);
        return void res.json(localAgentDetail(record, reviews.issue(record), dirty, agents.nativeObservation(record.id), agents.progress(record.id)));
      }
      throw new Error('Invalid request id');
    } catch (error) {
      const code = (error as { code?: string }).code;
      const mapped = Date.now() >= Number(req.query.deadline) || code === 'WRITE_READ_UNAVAILABLE' ? 'INBOX_TIMEOUT' :
        code === 'COMMAND_REQUEST_NOT_FOUND' || code === 'WRITE_REQUEST_NOT_FOUND' || code === 'COMMAND_RESULT_UNAVAILABLE' || code === 'AGENT_NOT_FOUND' ? 'INBOX_NOT_FOUND' :
        code === 'WRITE_REQUEST_NOT_PENDING' ? 'INBOX_NOT_PENDING' : 'INBOX_UNAVAILABLE';
      if (!res.headersSent && !res.destroyed) res.status(503).json({ error: mapped, message: 'Inbox observation failed or was incomplete.' });
    } finally { req.removeListener('aborted', abort); res.removeListener('close', abort); }
  });
  return router;
}
