import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AgentRecord } from './store.js';

/** Per-broker review capability binds approval to the complete immutable detail. */
export class AgentReviewTokens {
  private readonly secret = randomBytes(32);
  issue(record: AgentRecord): string {
    return createHmac('sha256', this.secret).update(JSON.stringify([record.id, record.workspaceId, record.worktreeId ?? null,
      record.targetRoot, record.prompt, record.model, record.effort, record.createdAt, record.expiresAt])).digest('hex');
  }
  verify(record: AgentRecord, token: unknown): boolean {
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return false;
    return timingSafeEqual(Buffer.from(this.issue(record), 'hex'), Buffer.from(token, 'hex'));
  }
}
