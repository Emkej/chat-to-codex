import { describe, expect, it } from 'vitest';
import { AgentReviewTokens } from '../src/agent-requests/review.js';
import type { AgentRecord } from '../src/agent-requests/store.js';

describe('agent review capability', () => {
  it('binds the reviewed content and is invalid after a broker restart', () => {
    const record: AgentRecord = { id: `ar_${'a'.repeat(24)}`, kind: 'agent', status: 'pending', workspaceId: 'ws', targetRoot: '/workspace',
      prompt: 'synthetic', model: 'luna', effort: 'low', createdAt: '2026-01-01T00:00:00Z', expiresAt: '2026-01-01T01:00:00Z' };
    const first = new AgentReviewTokens(), token = first.issue(record);
    expect(first.verify(record, token)).toBe(true);
    expect(first.verify({ ...record, prompt: 'changed' }, token)).toBe(false);
    expect(first.verify({ ...record, targetRoot: '/elsewhere' }, token)).toBe(false);
    expect(first.verify(record, 'bad')).toBe(false);
    expect(new AgentReviewTokens().verify(record, token)).toBe(false);
  });
});
