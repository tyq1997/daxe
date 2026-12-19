/* eslint-disable @typescript-eslint/no-explicit-any -- MCP JSON-RPC 响应是动态结构 */
/**
 * TAN-11128：外部 Worker 的模型登记与派单选型。
 *
 * 回归目标（修复前三个真实故障）：
 * 1. external Agent 的 available_models 被 models() 的合并分支丢弃 → 永远「未报告可用模型」；
 * 2. Worker 没有任何登记自己可用模型的手段 → 远程接入必然卡死在派单；
 * 3. 派单报错没有可执行的下一步。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AuthService } from '../auth/service.ts';
import { TeamsService } from '../teams/service.ts';
import { LOCAL_MCP_PATH } from './routes.ts';

const authSecret = 'agent-models-test-secret-0123456789';
const dashboardToken = 'agent-models-dashboard-token';
const password = 'fixture-password-123';

interface Fixture {
  handle: DbHandle;
  app: Awaited<ReturnType<typeof buildApp>>;
  teams: TeamsService;
  connect: (token: string) => Promise<Client>;
  createUser: (email: string, name: string) => Promise<{ id: string; token: string }>;
  createExternalAgent: (token: string, teamId: string, name: string) => Promise<string>;
}

async function fixture(t: TestContext): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-agent-models-'));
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

  const createUser = async (email: string, name: string) => {
    await auth.syncCentralIdentity({ email, password, name, emailVerified: true });
    const result = await auth.login({ email, password });
    return { id: result.user.id, token: result.tokens.accessToken };
  };
  const connect = async (token: string) => {
    const client = new Client({ name: 'daxe-agent-models-test', version: '1.0.0' });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(LOCAL_MCP_PATH, origin), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
      { timeout: 5000 },
    );
    return client;
  };
  const createExternalAgent = async (token: string, teamId: string, name: string) => {
    const result = await app.inject({
      method: 'POST', url: '/api/agents', remoteAddress: '192.0.2.10',
      headers: { authorization: 'Bearer ' + token, 'x-daex-team': teamId },
      payload: { name, adapterType: 'external', teamId, scope: 'remote' },
    });
    assert.equal(result.statusCode, 201, result.body);
    return (JSON.parse(result.body) as { id: string }).id;
  };
  return { handle, app, teams, connect, createUser, createExternalAgent };
}

/** 工具返回体：成功在 structuredContent，失败在 content[0].text 的 JSON。 */
function toolPayload(result: unknown): Record<string, any> {
  const value = result as {
    structuredContent?: unknown;
    content?: Array<{ text?: string }>;
    isError?: boolean;
  };
  if (value.structuredContent) return value.structuredContent as Record<string, any>;
  const raw = value.content?.[0]?.text ?? '{}';
  try {
    return JSON.parse(raw) as Record<string, any>;
  } catch {
    throw new Error(`工具返回的不是 JSON：${raw.slice(0, 300)}`);
  }
}

test('未登记模型时 list_agent_models 为空，派单给出可执行的报错', async t => {
  const f = await fixture(t);
  const owner = await f.createUser('owner@example.com', 'Owner');
  const team = f.teams.createTeam(owner.id, { name: 'Models', key: 'MDL' });
  const workerId = await f.createExternalAgent(owner.token, team.id, '远程 DSH');
  const client = await f.connect(owner.token);

  const models = toolPayload(await client.callTool({
    name: 'list_agent_models', arguments: { teamId: team.id, agentName: '远程 DSH' },
  }));
  assert.deepEqual(models.models, [], '未登记时应为空');
  assert.equal(models.defaultModel, null);

  const issue = toolPayload(await client.callTool({
    name: 'create_issue', arguments: { teamId: team.id, title: '桌面新建 txt', state: 'todo' },
  }));
  const issueId = issue.id as string;
  assert.ok(issueId, `建单失败：${JSON.stringify(issue)}`);

  const dispatched = toolPayload(await client.callTool({
    name: 'dispatch_issue_to_agent',
    arguments: { teamId: team.id, agentId: workerId, id: issueId, complexity: 'low' },
  }));
  assert.equal(dispatched.code, 'VALIDATION_ERROR');
  assert.match(dispatched.message, /未报告可用模型/);
});

test('register_agent_models 登记后可被 list_agent_models 读到并用于派单选型', async t => {
  const f = await fixture(t);
  const owner = await f.createUser('owner2@example.com', 'Owner');
  const team = f.teams.createTeam(owner.id, { name: 'Models2', key: 'MD2' });
  const workerId = await f.createExternalAgent(owner.token, team.id, '远程 DSH');
  const client = await f.connect(owner.token);

  const registered = toolPayload(await client.callTool({
    name: 'register_agent_models',
    arguments: {
      teamId: team.id, agentName: '远程 DSH',
      models: ['deepseek-v4-1-flash', 'deepseek-v4-1-pro'], defaultModel: 'deepseek-v4-1-flash',
    },
  }));
  assert.deepEqual(registered.models, ['deepseek-v4-1-flash', 'deepseek-v4-1-pro']);
  assert.equal(registered.defaultModel, 'deepseek-v4-1-flash');
  assert.equal(registered.added.length, 2);

  // 合并语义：再来一次只加不删。
  const merged = toolPayload(await client.callTool({
    name: 'register_agent_models',
    arguments: { teamId: team.id, agentId: workerId, models: ['deepseek-v4-1-pro'] },
  }));
  assert.deepEqual(merged.models, ['deepseek-v4-1-flash', 'deepseek-v4-1-pro'], '重复登记不应丢项');
  assert.deepEqual(merged.added, []);

  // 覆盖语义。
  const replaced = toolPayload(await client.callTool({
    name: 'register_agent_models',
    arguments: { teamId: team.id, agentId: workerId, models: ['deepseek-v4-1-flash'], merge: false },
  }));
  assert.deepEqual(replaced.models, ['deepseek-v4-1-flash']);

  // 回归点：external + 非空 live 时，登记过的模型不能被合并分支丢掉。
  const catalog = toolPayload(await client.callTool({
    name: 'list_agent_models', arguments: { teamId: team.id, agentId: workerId },
  }));
  assert.deepEqual(catalog.models.map((model: { id: string }) => model.id), ['deepseek-v4-1-flash']);
  assert.equal(catalog.defaultModel, 'deepseek-v4-1-flash');

  const issue = toolPayload(await client.callTool({
    name: 'create_issue', arguments: { teamId: team.id, title: '桌面新建 txt', state: 'todo' },
  }));
  const issueId = issue.id as string;
  assert.ok(issueId, `建单失败：${JSON.stringify(issue)}`);
  const dispatched = toolPayload(await client.callTool({
    name: 'dispatch_issue_to_agent',
    arguments: { teamId: team.id, agentId: workerId, id: issueId, complexity: 'low' },
  }));
  assert.equal(dispatched.code, undefined, `派单不应再被模型校验拦下：${JSON.stringify(dispatched)}`);
  assert.equal(dispatched.model, 'deepseek-v4-1-flash');
  assert.equal(dispatched.complexity, 'low');
  assert.equal(dispatched.selection, 'automatic');
});

test('register_agent_models 校验：超 50 个在 schema 层拒绝，agentId 与 agentName 互斥', async t => {
  const f = await fixture(t);
  const owner = await f.createUser('owner3@example.com', 'Owner');
  const team = f.teams.createTeam(owner.id, { name: 'Models3', key: 'MD3' });
  const workerId = await f.createExternalAgent(owner.token, team.id, '远程 DSH');
  const client = await f.connect(owner.token);

  // 上限由 inputSchema 的 max(50) 兜住；具体在客户端还是服务端拒绝由 SDK 决定，
  // 这里只要求「被拒且不写库」。
  const tooMany = await client.callTool({
    name: 'register_agent_models',
    arguments: { teamId: team.id, agentId: workerId, models: Array.from({ length: 51 }, (_, i) => `m-${i}`) },
  });
  const tooManyValue = tooMany as { isError?: boolean; content?: Array<{ text?: string }> };
  assert.equal(tooManyValue.isError, true, `超过 50 个必须被拒：${JSON.stringify(tooManyValue.content)}`);

  const both = toolPayload(await client.callTool({
    name: 'register_agent_models',
    arguments: { teamId: team.id, agentId: workerId, agentName: '远程 DSH', models: ['x'] },
  }));
  assert.equal(both.code, 'VALIDATION_ERROR', 'agentId 与 agentName 互斥');

  // 互斥校验失败不能写库。
  const after = toolPayload(await client.callTool({
    name: 'list_agent_models', arguments: { teamId: team.id, agentId: workerId },
  }));
  assert.deepEqual(after.models, []);
});
