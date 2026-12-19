import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AuthService } from '../auth/service.ts';
import { TeamsService } from '../teams/service.ts';
import { LOCAL_MCP_PATH } from './routes.ts';

const authSecret = 's'.repeat(40);
const dashboardToken = 'isolated-mcp-test-dashboard';
const credentials = { email: 'mcp-client@example.com', password: 'fixture-password-123' };

for (const existingDatabase of [false, true]) {
  test(`本机 MCP 在${existingDatabase ? '已有' : '全新'}数据库上通过 SDK 连接与读取`, async (t) => {
    const temp = mkdtempSync(join(tmpdir(), 'daxe-local-mcp-'));
    const path = join(temp, 'daex.db');
    const handle = openDatabase(path);
    migrateDatabase(handle);
    const auth = new AuthService(handle, { secret: authSecret });
    const fixtureUser = () => auth.syncCentralIdentity({
      ...credentials, name: 'MCP test account', emailVerified: true,
    });
    const teams = new TeamsService(handle);
    const app = buildApp({
      dbHandle: handle,
      auth: { secret: authSecret },
      env: { NODE_ENV: 'test', LOG_LEVEL: 'silent', AUTH_TOKEN: dashboardToken, DAEX_DB_PATH: path, DAEX_ENABLE_LOCAL_MCP: '1' },
    });
    const client = new Client({ name: 'daxe-local-mcp-test', version: '1.0.0' });
    t.after(async () => {
      try {
        await client.close();
        await app.close();
      } finally {
        closeDatabase(handle);
        rmSync(temp, { recursive: true, force: true });
      }
    });
    if (existingDatabase) {
      await fixtureUser();
      const user = await auth.login(credentials);
      teams.createTeam(user.user.id, { name: 'Visible team', key: 'VIS' });
      handle.sqlite.prepare("INSERT INTO teams(id, name, key) VALUES ('hidden', 'Hidden team', 'HID')").run();
    }
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    if (!existingDatabase) await fixtureUser();
    const login = await fetch(`${origin}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(credentials),
    });
    assert.equal(login.status, 200);
    const { tokens, user } = await login.json() as { tokens: { accessToken: string }; user: { id: string } };
    const authorization = `Bearer ${tokens.accessToken}`;
    const url = new URL(LOCAL_MCP_PATH, origin);
    const requestOptions = { timeout: 5000 };
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization } } }), requestOptions);
    assert.deepEqual(client.getServerVersion(), { name: 'daxe', version: '1.0.0' });
    assert.ok(client.getServerCapabilities()?.tools);
    const { tools } = await client.listTools(undefined, requestOptions);
    const toolNames = tools.map((tool) => tool.name);
    assert.deepEqual(toolNames.slice(0, 2), ['get_workspace_info', 'revoke_current_credential']);
    for (const name of [
      'list_teams', 'list_team_members', 'search_issues', 'get_issue', 'create_issue',
      'update_issue', 'set_issue_state', 'list_projects', 'get_project', 'create_project',
      'update_project', 'list_milestones', 'create_milestone', 'update_milestone',
      'list_labels', 'set_issue_labels', 'list_comments', 'add_comment',
      'list_kb_collections', 'search_kb', 'get_kb_document', 'get_honcho_status',
      'search_team_memory', 'save_team_memory', 'claim_issue', 'renew_issue_lease',
      'release_issue_lease', 'report_issue_result',
      // TAN-11028：调度计划与移除/恢复/永久删除
      'plan_issue_dispatch', 'get_dispatch_plan', 'apply_dispatch_plan',
      'archive_issue', 'restore_issue', 'delete_issue_permanently',
    ]) {
      assert.ok(toolNames.includes(name), `缺少工具 ${name}`);
    }
    assert.equal(tools[0]?.annotations?.readOnlyHint, true);
    assert.ok(tools[0]?.outputSchema);

    const result = await client.callTool({ name: 'get_workspace_info', arguments: { includeTeamCount: true } }, undefined, requestOptions);
    assert.deepEqual(result.structuredContent, {
      mode: 'local',
      account: { id: user.id, name: 'MCP test account' },
      availableTeamCount: existingDatabase ? 1 : 0,
    });
    const invalid = await client.callTool({ name: 'get_workspace_info', arguments: { includeTeamCount: 'yes' } }, undefined, requestOptions);
    assert.equal(invalid.isError, true);
    assert.match(JSON.stringify(invalid.content), /includeTeamCount/);
    const workerOnly = await client.callTool({ name: 'claim_issue', arguments: {} }, undefined, requestOptions);
    assert.equal(workerOnly.isError, true);
    assert.match(JSON.stringify(workerOnly.content), /仅对已授权 Agent 开放/i);

    const post = (headers: Record<string, string>) => fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    const unauthorized = await post({ 'x-daex-token': dashboardToken, 'x-daex-user': user.id });
    assert.equal(unauthorized.status, 401);
    await unauthorized.arrayBuffer();
    const foreignOrigin = await post({ authorization, origin: 'https://unrelated.example' });
    assert.equal(foreignOrigin.status, 403);
    await foreignOrigin.arrayBuffer();
    const foreignHost = await app.inject({ method: 'POST', url: LOCAL_MCP_PATH, headers: { authorization, host: 'unrelated.example' }, payload: {} });
    assert.equal(foreignHost.statusCode, 403);
    const foreignPeer = await app.inject({ method: 'POST', url: LOCAL_MCP_PATH, headers: { authorization }, remoteAddress: '192.0.2.10', payload: {} });
    assert.equal(foreignPeer.statusCode, 403);

    const identity = auth.me(tokens.accessToken);
    auth.revokeSession(user.id, identity.sessionId);
    const revoked = await post({ authorization });
    assert.equal(revoked.status, 401);
    await revoked.arrayBuffer();
  });
}

test('默认服务不注册本机 MCP 路由', async (t) => {
  const app = buildApp({ env: { NODE_ENV: 'test', AUTH_TOKEN: dashboardToken, LOG_LEVEL: 'silent' } });
  t.after(() => app.close());
  const response = await app.inject({ method: 'GET', url: LOCAL_MCP_PATH });
  assert.equal(response.statusCode, 404);
});
