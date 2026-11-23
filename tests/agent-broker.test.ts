import path from 'node:path';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startBroker, type Broker } from '../src/broker/server.js';
import { BROKER_DEFAULT_READ_SCOPES } from '../src/auth/store.js';
import { isolateStateDir, makeTmpDir } from './helpers.js';
import type { AgentRequestStore } from '../src/agent-requests/store.js';

let broker: Broker | undefined;
const clients: Client[] = [];
afterEach(async () => { await Promise.all(clients.splice(0).map(client => client.close())); await broker?.close(); broker = undefined; });
function json(result: { content?: unknown }): any { return JSON.parse((result.content as { text: string }[])[0]!.text); }
async function client(scopes: string[]): Promise<Client> {
  const token = broker!.authStore.issueTokens({ clientId: `agent-test-${clients.length}`, scopes });
  const c = new Client({ name: 'agent-test', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(broker!.localBaseUrl() + '/mcp'), { requestInit: { headers: { authorization: `Bearer ${token.accessToken}` } } }));
  clients.push(c); return c;
}

describe('agent broker capability', () => {
  it('exposes installation-scoped cursor changes through the actual local CLI', async () => {
    const state = isolateStateDir(), root = makeTmpDir('agent-changes-target');
    broker = await startBroker({ stateDir: state, port: 0, authStoreFile: path.join(state, 'auth.json') });
    const installation = broker.installation.installationId;
    const run = async (cursor?: string) => {
      const args = ['--import', 'tsx', path.resolve('src/cli/index.ts'), 'agent-changes', '--expected-installation', installation, '--json', ...(cursor ? [`--cursor=${cursor}`] : [])];
      const result = await promisify(execFile)(process.execPath, args, { env: { ...process.env, C2C_STATE_DIR: state } });
      return JSON.parse(result.stdout);
    };
    const baseline = await run();
    expect(baseline).toMatchObject({ schema_version: 1, reset: true, rows: [] });
    const workspaceId = broker.registry.register({ root }).id;
    const request = broker.agentRequests!.create({ workspaceId, prompt: 'synthetic private text', model: 'gpt-6-luna', effort: 'low' });
    const store = (broker.agentRequests as any).options.store as AgentRequestStore;
    store.update({ ...request, status: 'running' });
    store.update({ ...request, status: 'completed', resolvedAt: new Date().toISOString() });
    await broker.close();
    broker = await startBroker({ stateDir: state, port: 0, authStoreFile: path.join(state, 'auth.json') });
    expect(broker.installation.installationId).toBe(installation);
    const changes = await run(baseline.cursor);
    expect(changes.reset).toBe(false);
    expect(changes.rows.map((row: any) => row.status)).toEqual(['completed']);
    expect(JSON.stringify(changes)).not.toContain('synthetic private text');
    expect((await run(changes.cursor)).rows).toEqual([]);
    const denied = await fetch(`${broker.localBaseUrl()}/admin/inbox/agent-changes`);
    expect(denied.status).toBe(404);
  });
  it('blocks agent starts if command recovery fails while keeping broker reads available', async () => {
    const state = isolateStateDir(), root = makeTmpDir('agent-recovery-target');
    fs.mkdirSync(path.join(state, 'command-requests'), { recursive: true });
    fs.writeFileSync(path.join(state, 'command-requests', `cr_${'b'.repeat(24)}.json`), '{}');
    broker = await startBroker({ stateDir: state, port: 0, authStoreFile: path.join(state, 'auth.json') });
    expect(broker.commandRequests).toBeUndefined();
    const workspaceId = broker.registry.register({ root }).id;
    const request = broker.agentRequests!.create({ workspaceId, prompt: 'synthetic', model: 'gpt-6-luna', effort: 'low' });
    await expect(broker.agentRequests!.approve(request.id)).rejects.toMatchObject({ code: 'AGENT_RECOVERY_REQUIRED' });
    expect(broker.agentRequests!.get(request.id).status).toBe('pending');
  });
  it('requires the explicit scope, creates no process, and preserves target isolation', async () => {
    const state = isolateStateDir(), root = makeTmpDir('agent-broker-target'), other = makeTmpDir('agent-broker-other');
    broker = await startBroker({ stateDir: state, port: 0, authStoreFile: path.join(state, 'auth.json') });
    const workspace = broker.registry.register({ root }).id, otherWorkspace = broker.registry.register({ root: other }).id;
    expect(BROKER_DEFAULT_READ_SCOPES).not.toContain('agent.task');
    const denied = await client(['workspace.read', 'workspace.write', 'workspace.command']);
    const proposal = { workspace, prompt: 'synthetic task', model: 'gpt-6-luna', effort: 'low' };
    expect(json(await denied.callTool({ name: 'propose_agent_task', arguments: proposal })).error).toBe('INSUFFICIENT_SCOPE');
    const c = await client(['agent.task']);
    const names = (await c.listTools()).tools.map(tool => tool.name);
    expect(names).toContain('propose_agent_task');
    expect(names).not.toContain('approve_agent_task');
    const result = json(await c.callTool({ name: 'propose_agent_task', arguments: proposal }));
    expect(result).toMatchObject({ status: 'pending', workspace_id: workspace });
    expect(result.request_id).toMatch(/^ar_[a-f0-9]{24}$/);
    expect(JSON.stringify(result)).not.toContain(root);
    expect(JSON.stringify(result)).not.toContain(proposal.prompt);
    expect(json(await c.callTool({ name: 'get_agent_task', arguments: { workspace: otherWorkspace, request_id: result.request_id } })).error).toBe('AGENT_NOT_FOUND');
    expect(broker.agentRequests!.get(result.request_id).status).toBe('pending');
    const admin = `${broker.localBaseUrl()}/admin/agent-requests/${result.request_id}`;
    const headers = { authorization: `Bearer ${broker.adminToken}`, 'content-type': 'application/json' };
    for (const body of [{}, { review_token: 'a'.repeat(64) }]) {
      const response = await fetch(`${admin}/approve`, { method: 'POST', headers, body: JSON.stringify(body) });
      expect(response.status).toBe(409);
      expect((await response.json()).error).toBe('AGENT_REVIEW_REQUIRED');
    }
    const local = await (await fetch(admin, { headers })).json();
    expect(local.review_token).toMatch(/^[a-f0-9]{64}$/);
    expect(broker.agentRequests!.get(result.request_id).status).toBe('pending');
  });
});
