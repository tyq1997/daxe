/* eslint-disable @typescript-eslint/no-explicit-any -- MCP JSON-RPC 响应是动态结构 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { KbStore } from '../kb/store.ts';
import { AuthService } from '../auth/service.ts';
import { TeamsService } from '../teams/service.ts';
import { LOCAL_MCP_PATH } from './routes.ts';

const authSecret = 'knowledge-tools-test-secret-0123456789';
const dashboardToken = 'knowledge-tools-dashboard-token';
const password = 'fixture-password-123';

interface Fixture {
  handle: DbHandle;
  origin: string;
  connect: (token: string) => Promise<Client>;
  createUser: (email: string, name: string) => Promise<{ id: string; token: string }>;
  teams: TeamsService;
  createAgentClient: (agentId: string, teamId: string) => Promise<Client & { token: string }>;
  rawCall: (
    token: string,
    rpcId: number,
    name: string,
    args: Record<string, unknown>,
    idempotencyKey?: string,
  ) => Promise<{ status: number; body: Record<string, unknown> }>;
}

async function fixture(t: TestContext): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-mcp-knowledge-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const auth = new AuthService(handle, { secret: authSecret });
  const teams = new TeamsService(handle);
  const app = buildApp({
    dbHandle: handle,
    auth: { secret: authSecret },
    env: {
      NODE_ENV: 'test', LOG_LEVEL: 'silent', AUTH_TOKEN: dashboardToken, DAEX_DB_PATH: dbPath,
      DAEX_ENABLE_LOCAL_MCP: '1', DAEX_RATE_LIMIT: 'off',
      // 不配置 Honcho → 未启用分支；知识库必须照常可用。
      DAEX_HONCHO_API_KEY: '', DAEX_HONCHO_BASE_URL: 'https://api.honcho.dev',
    },
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const clients: Client[] = [];
  t.after(async () => {
    for (const client of clients) await client.close().catch(() => undefined);
    await app.close();
    closeDatabase(handle);
    rmSync(dir, { recursive: true, force: true });
  });

  const connect = async (token: string) => {
    const client = new Client({ name: 'daxe-knowledge-tools-test', version: '1.0.0' });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(LOCAL_MCP_PATH, origin), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
      { timeout: 5000 },
    );
    return client;
  };
  const createUser = async (email: string, name: string) => {
    await auth.syncCentralIdentity({ email, password, name, emailVerified: true });
    const result = await auth.login({ email, password });
    return { id: result.user.id, token: result.tokens.accessToken };
  };
  const createAgentClient = async (agentId: string, teamId: string) => {
    handle.sqlite
      .prepare('INSERT INTO agents (id, name, team_id, adapter_type, enabled) VALUES (?, ?, ?, ?, 1)')
      .run(agentId, `Agent ${agentId}`, teamId, 'external');
    const workerToken = `daxe_agent_${randomUUID().replace(/-/g, '').padEnd(43, '0').slice(0, 43)}`;
    handle.sqlite.prepare('INSERT INTO agent_worker_keys (agent_id, token_hash) VALUES (?, ?)')
      .run(agentId, createHash('sha256').update(workerToken).digest('hex'));
    const client = (await connect(workerToken)) as Client & { token: string };
    client.token = workerToken;
    return client;
  };
  const rawCall: Fixture['rawCall'] = async (token, rpcId, name, args, idempotencyKey) => {
    const params: Record<string, unknown> = { name, arguments: args };
    if (idempotencyKey) params['_meta'] = { idempotencyKey };
    const response = await fetch(`${origin}${LOCAL_MCP_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method: 'tools/call', params }),
    });
    const envelope = JSON.parse(await response.text()) as Record<string, any>;
    return {
      status: response.status,
      body: (envelope.result ?? envelope.error ?? envelope) as Record<string, any>,
    };
  };
  return { handle, origin, connect, createUser, teams, createAgentClient, rawCall };
}

function payload(result: unknown): Record<string, any> {
  const structured = (result as { structuredContent?: Record<string, any> })?.structuredContent;
  if (structured) return structured;
  const content = (result as { content?: Array<{ text?: string }> })?.content;
  return JSON.parse(content?.[0]?.text ?? '{}') as Record<string, any>;
}

function errorCode(result: unknown): string | undefined {
  const content = (result as { content?: unknown })?.content as Array<{ text?: string }> | undefined;
  try {
    return (JSON.parse(content?.[0]?.text ?? '{}') as { code?: string }).code;
  } catch {
    return undefined;
  }
}

function seedCollection(handle: DbHandle, name: string, aclTeam: string, text: string): string {
  const store = new KbStore(handle);
  const id = store.ensureCollection(name);
  handle.sqlite
    .prepare('INSERT INTO kb_collection_acl (collection_id, team_id, created_at) VALUES (?, ?, ?)')
    .run(id, aclTeam, '2026-01-01T00:00:00.000Z');
  const source = store.upsertSource({
    collectionId: id, path: `/docs/${name}.md`, kind: 'file', sizeBytes: text.length,
    contentHash: store.fileHash(text), mtimeMs: Date.parse('2026-01-01T00:00:00.000Z'),
  });
  store.indexDocument({
    collectionId: id, sourceId: source.id, title: `${name} 文档`, body: text,
    chunks: [{ ordinal: 0, text, charCount: text.length, contentHash: store.fileHash(text) }],
  });
  return id;
}

test('TAN-11000：知识库按集合/团队过滤带引用，Honcho 未启用仍可检索且提示清楚', async (t) => {
  const f = await fixture(t);
  const userA = await f.createUser('kb-owner-a@example.com', 'KB Owner A');
  const userB = await f.createUser('kb-owner-b@example.com', 'KB Owner B');
  const teamA = f.teams.createTeam(userA.id, { name: 'KB A', key: 'KBA' });
  const teamB = f.teams.createTeam(userB.id, { name: 'KB B', key: 'KBB' });
  const clientA = await f.connect(userA.token);
  const clientB = await f.connect(userB.token);

  const docA = seedCollection(f.handle, 'team-a-runbook', teamA.id, '团队 A 的部署手册：blue-green 发布流程。');
  seedCollection(f.handle, 'team-b-secret', teamB.id, '团队 B 的机密预算与薪酬数据。');

  // 集合列表按团队隔离。
  const collectionsA = payload(await clientA.callTool({ name: 'list_kb_collections', arguments: {} }, undefined, { timeout: 5000 }));
  assert.ok(collectionsA.items.some((item: any) => item.id === docA));
  assert.ok(!collectionsA.items.some((item: any) => item.name === 'team-b-secret'));

  // 检索命中带引用来源（sourcePath / snippet）。
  const search = payload(await clientA.callTool({
    name: 'search_kb', arguments: { collection: 'team-a-runbook', query: '部署' },
  }, undefined, { timeout: 5000 }));
  assert.ok(search.total >= 1, '知识库检索有命中');
  const hit = search.items[0];
  assert.ok(hit.citation, '命中带引用');
  assert.ok(hit.citation.sourcePath.includes('team-a-runbook'));
  assert.ok(typeof hit.citation.snippet === 'string');

  // 跨团队集合不可见。
  const cross = await clientA.callTool({
    name: 'search_kb', arguments: { collection: 'team-b-secret', query: '预算' },
  }, undefined, { timeout: 5000 });
  assert.equal(cross.isError, true);
  assert.ok(['FORBIDDEN', 'NOT_FOUND'].includes(errorCode(cross) ?? ''));

  // Honcho 未启用：明确提示，且不影响 KB 工具。
  const status = payload(await clientA.callTool({ name: 'get_honcho_status', arguments: {} }, undefined, { timeout: 5000 }));
  assert.equal(status.configured, false);
  const memory = await clientA.callTool({
    name: 'search_team_memory', arguments: { query: '部署' },
  }, undefined, { timeout: 5000 });
  assert.equal(memory.isError, true);
  assert.match(JSON.stringify(memory.content), /Honcho 尚未启用.*知识库工具可正常使用/);
  const kbStillWorks = payload(await clientA.callTool({
    name: 'search_kb', arguments: { collection: 'team-a-runbook', query: 'blue-green' },
  }, undefined, { timeout: 5000 }));
  assert.ok(kbStillWorks.total >= 1, 'Honcho 关闭时 KB 仍可用');

  // 用户凭据不能认领。
  const claimAsUser = await clientB.callTool({ name: 'claim_issue', arguments: {} }, undefined, { timeout: 5000 });
  assert.equal(claimAsUser.isError, true);
  assert.match(JSON.stringify(claimAsUser.content), /仅对已授权 Agent 开放/);

  // Agent 凭据可查询本团队记忆状态，但不能跨团队。
  const agent = await f.createAgentClient(randomUUID(), teamA.id);
  const agentStatus = payload(await agent.callTool({ name: 'get_honcho_status', arguments: {} }, undefined, { timeout: 5000 }));
  assert.equal(agentStatus.teamId, teamA.id);
  const agentCross = await agent.callTool({
    name: 'get_honcho_status', arguments: { teamId: teamB.id },
  }, undefined, { timeout: 5000 });
  assert.equal(agentCross.isError, true);
  assert.equal(errorCode(agentCross), 'FORBIDDEN');
});

test('TAN-11010 集成：认领写入回放不会把新一次认领当成旧请求', async (t) => {
  const f = await fixture(t);
  const owner = await f.createUser('claim-replay-owner@example.com', 'Claim Replay Owner');
  const team = f.teams.createTeam(owner.id, { name: 'Claim Replay', key: 'CLM' });
  const agent = await f.createAgentClient('claim-agent', team.id);
  f.handle.sqlite
    .prepare("UPDATE agents SET auto_process_mode = 'all' WHERE id = ?")
    .run('claim-agent');
  for (const id of ['claim-replay-1', 'claim-replay-2']) {
    f.handle.sqlite
      .prepare(
        `INSERT INTO issues (id, identifier, title, state, priority, assignee_type, assignee_id,
                             creator_type, creator_id, team_id, created_at, updated_at, version)
         VALUES (?, ?, ?, 'todo', 'medium', NULL, NULL, 'user', ?, ?, '2026-01-01T00:00:00.000Z',
                 '2026-01-01T00:00:00.000Z', 1)`,
      )
      .run(id, `DCL-${id}`, `issue ${id}`, owner.id, team.id);
  }

  const first = await f.rawCall(agent.token, 1, 'claim_issue', {}, 'claim-once');
  assert.equal(first.status, 200);
  assert.equal(first.body.isError, undefined, JSON.stringify(first.body));
  const firstRun = payload(first.body).task?.runId as string | undefined;
  assert.ok(firstRun, '第一次认领应产生 runId');

  const released = await f.rawCall(agent.token, 2, 'release_issue_lease',
    { runId: firstRun }, 'release-once');
  assert.equal(released.body.isError, undefined, JSON.stringify(released.body));

  // 同一显式幂等键 + 同样的空参数：必须是新一次认领，而不是回放旧 runId。
  const second = await f.rawCall(agent.token, 3, 'claim_issue', {}, 'claim-once');
  assert.equal(second.status, 200);
  assert.equal(second.body.isError, undefined, JSON.stringify(second.body));
  const secondRun = payload(second.body).task?.runId as string | undefined;
  assert.ok(secondRun, '第二次认领应产生 runId');
  assert.notEqual(secondRun, firstRun, '新一次认领不能复用旧请求的回放结果');
});
