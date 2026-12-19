import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AuthService } from '../auth/service.ts';
import { TeamsService } from '../teams/service.ts';
import { LOCAL_MCP_PATH } from './routes.ts';

const authSecret = 'dispatch-plan-tools-test-secret-0123456789';
const dashboardToken = 'dispatch-plan-tools-dashboard-token';
const password = 'fixture-password-123';

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-mcp-dispatch-plan-'));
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
    const client = new Client({ name: 'daxe-dispatch-plan-test', version: '1.0.0' });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(LOCAL_MCP_PATH, origin), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
      { timeout: 5000 },
    );
    return client;
  };
  return { handle, teams, origin, createUser, connect };
}

interface PlanResult {
  id: string;
  planKey: string;
  state: string;
  recomputeOf: string | null;
  analysis: {
    scanned: number;
    selected: Array<{ issueId: string; identifier: string }>;
    skipped: Array<{ identifier: string; reason: string }>;
  };
  preview: Array<{ status: string }>;
  results: Array<{ status: string; issueId?: string; identifier?: string; currentVersion?: number }>;
}

interface IssueResult {
  id: string;
  identifier: string;
  version: number;
}

interface ArchiveResult {
  archived: boolean;
  changed: boolean;
}

/** 工具结果的 structuredContent / text 统一取出为给定形状（不做额外断言）。 */
function payload<T>(result: unknown): T {
  const structured = (result as { structuredContent?: unknown })?.structuredContent;
  if (structured) return structured as T;
  const content = (result as { content?: Array<{ text?: string }> })?.content;
  return JSON.parse(content?.[0]?.text ?? '{}') as T;
}

function errorCode(result: unknown): string | undefined {
  const content = (result as { content?: unknown })?.content as Array<{ text?: string }> | undefined;
  try {
    return (JSON.parse(content?.[0]?.text ?? '{}') as { code?: string }).code;
  } catch {
    return undefined;
  }
}

const timeout = { timeout: 8000 };

test('TAN-11028：MCP 计划→应用→归档→恢复走真实工具，永久删除受权限约束', async (t) => {
  const f = await fixture(t);
  const owner = await f.createUser('dispatch-owner@example.com', 'Dispatch Owner');
  const outsider = await f.createUser('dispatch-outside@example.com', 'Outsider');
  const member = await f.createUser('dispatch-member@example.com', 'Member');
  const team = f.teams.createTeam(owner.id, { name: 'Dispatch Team', key: 'DSP' });
  // 普通成员：有 issue.write，但没有 issue.delete。
  const now = new Date().toISOString();
  f.handle.sqlite
    .prepare('INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(team.id, member.id, 'member', now, now);

  const ownerClient = await f.connect(owner.token);
  const memberClient = await f.connect(member.token);
  const outsiderClient = await f.connect(outsider.token);

  // 1) 用真实工具造两条待办 + 一条已完成。
  for (const [title, extra] of [
    ['登录接口联调', { state: 'todo' }],
    ['登录页文案', { state: 'done' }],
  ] as const) {
    const result = await ownerClient.callTool(
      { name: 'create_issue', arguments: { teamId: team.id, title, ...extra } },
      undefined,
      timeout,
    );
    assert.ok(!result.isError, `create_issue 失败：${JSON.stringify(result)}`);
  }
  const [first, second] = f.handle.sqlite
    .prepare('SELECT identifier, state FROM issues WHERE team_id = ? ORDER BY identifier ASC')
    .all(team.id) as Array<{ identifier: string; state: string }>;
  assert.ok(first && second);

  // 2) 按目标分析：只选未开始项，已完成项给出原因。
  const planned = payload<PlanResult>(await ownerClient.callTool({
    name: 'plan_issue_dispatch',
    arguments: {
      teamId: team.id,
      objective: { goal: '把登录相关待办推进到本轮', selection: { query: '登录' } },
      operations: [
        {
          kind: 'create',
          dedupeKey: 'dsp:checklist',
          draft: { title: '补登录页空态说明', priority: 'medium' },
        },
      ],
    },
  }, undefined, timeout));
  assert.equal(planned.state, 'planned');
  assert.equal(planned.analysis.scanned, 2);
  assert.deepEqual(planned.analysis.selected.map((item) => item.identifier), [first.identifier]);
  assert.equal(planned.analysis.skipped[0]?.reason, 'completed');
  assert.equal(planned.preview[0]?.status, 'applied', '预校验通过');

  // 3) 应用中：真实建单并落台账。
  const applied = payload<PlanResult>(await ownerClient.callTool({
    name: 'apply_dispatch_plan', arguments: { planId: planned.id },
  }, undefined, timeout));
  assert.equal(applied.state, 'applied');
  const createdResult = applied.results[0]!;
  assert.equal(createdResult.status, 'applied');
  const createdRow = f.handle.sqlite
    .prepare('SELECT title, team_id AS teamId FROM issues WHERE id = ?')
    .get(createdResult.issueId) as { title: string; teamId: string };
  assert.equal(createdRow.title, '补登录页空态说明');
  assert.equal(createdRow.teamId, team.id);
  const ledger = f.handle.sqlite
    .prepare('SELECT COUNT(*) AS n FROM dispatch_create_ledger WHERE team_id = ?')
    .get(team.id) as { n: number };
  assert.equal(ledger.n, 1);

  // 4) 重复计划不重复建单：同一目标换措辞再走一遍，命中台账。
  const replanned = payload<PlanResult>(await ownerClient.callTool({
    name: 'plan_issue_dispatch',
    arguments: {
      teamId: team.id,
      objective: { goal: '换个措辞再补一次空态说明', selection: { query: '登录' } },
      operations: [{ kind: 'create', dedupeKey: 'dsp:checklist', draft: { title: '补登录页空态说明' } }],
    },
  }, undefined, timeout));
  const reapplied = payload<PlanResult>(await ownerClient.callTool({
    name: 'apply_dispatch_plan', arguments: { planId: replanned.id },
  }, undefined, timeout));
  assert.equal(reapplied.results[0]!.status, 'deduplicated');
  assert.equal(reapplied.results[0]!.issueId, createdResult.issueId);
  const total = f.handle.sqlite
    .prepare('SELECT COUNT(*) AS n FROM issues WHERE team_id = ?')
    .get(team.id) as { n: number };
  assert.equal(total.n, 3, '第二次计划没有多建事项');

  // 5) 归档 → 恢复：默认移除可恢复。
  const archived = payload<ArchiveResult>(await ownerClient.callTool({
    name: 'archive_issue', arguments: { id: createdResult.identifier },
  }, undefined, timeout));
  assert.equal(archived.archived, true);
  assert.equal(archived.changed, true);
  const archivedAt = f.handle.sqlite
    .prepare('SELECT archived_at AS archivedAt FROM issues WHERE id = ?')
    .get(createdResult.issueId) as { archivedAt: string | null };
  assert.notEqual(archivedAt.archivedAt, null);

  const restored = payload<ArchiveResult>(await ownerClient.callTool({
    name: 'restore_issue', arguments: { id: createdResult.identifier },
  }, undefined, timeout));
  assert.equal(restored.archived, false);
  const restoredAt = f.handle.sqlite
    .prepare('SELECT archived_at AS archivedAt FROM issues WHERE id = ?')
    .get(createdResult.issueId) as { archivedAt: string | null };
  assert.equal(restoredAt.archivedAt, null, '恢复后重新进入调度范围');

  // 6) 永久删除：必须显式确认 + 具备 issue.delete。
  const noConfirm = await ownerClient.callTool({
    name: 'delete_issue_permanently', arguments: { id: createdResult.identifier },
  }, undefined, timeout);
  assert.equal(noConfirm.isError, true, '缺少 confirmPermanentDelete 必须拒绝');

  const memberDenied = await memberClient.callTool({
    name: 'delete_issue_permanently',
    arguments: { id: createdResult.identifier, confirmPermanentDelete: true },
  }, undefined, timeout);
  assert.equal(memberDenied.isError, true);
  assert.equal(errorCode(memberDenied), 'FORBIDDEN', '普通成员没有 issue.delete');
  assert.ok(
    f.handle.sqlite.prepare('SELECT 1 FROM issues WHERE id = ?').get(createdResult.issueId),
    '越权删除后事项仍在',
  );

  const ownerDeleted = await ownerClient.callTool({
    name: 'delete_issue_permanently',
    arguments: { id: createdResult.identifier, confirmPermanentDelete: true },
  }, undefined, timeout);
  assert.ok(!ownerDeleted.isError, `owner 永久删除失败：${JSON.stringify(ownerDeleted)}`);
  assert.equal(
    f.handle.sqlite.prepare('SELECT 1 FROM issues WHERE id = ?').get(createdResult.issueId),
    undefined,
    'owner 永久删除成功',
  );
  const ledgerAfter = f.handle.sqlite
    .prepare('SELECT COUNT(*) AS n FROM dispatch_create_ledger WHERE team_id = ?')
    .get(team.id) as { n: number };
  assert.equal(ledgerAfter.n, 0, '事项被永久删除后台账级联清除，可重新建单');

  // 7) 团队范围：他人的凭据既不能计划，也不能读该计划。
  const crossPlan = await outsiderClient.callTool({
    name: 'plan_issue_dispatch',
    arguments: { teamId: team.id, objective: { goal: '越权分析' } },
  }, undefined, timeout);
  assert.equal(crossPlan.isError, true);
  assert.equal(errorCode(crossPlan), 'FORBIDDEN');

  const crossRead = await outsiderClient.callTool({
    name: 'get_dispatch_plan', arguments: { planId: planned.id },
  }, undefined, timeout);
  assert.equal(crossRead.isError, true);
  assert.ok(['FORBIDDEN', 'NOT_FOUND'].includes(errorCode(crossRead) ?? ''));
});

test('TAN-11028：计划可重算，版本冲突不写入', async (t) => {
  const f = await fixture(t);
  const owner = await f.createUser('recompute-owner@example.com', 'Recompute Owner');
  const team = f.teams.createTeam(owner.id, { name: 'Recompute Team', key: 'RC' });
  const client = await f.connect(owner.token);

  const created = payload<IssueResult>(await client.callTool({
    name: 'create_issue', arguments: { teamId: team.id, title: '要提优先级的事项' },
  }, undefined, timeout));
  const issueId = created.id;
  const version = created.version;

  const planned = payload<PlanResult>(await client.callTool({
    name: 'plan_issue_dispatch',
    arguments: {
      teamId: team.id,
      objective: { goal: '提优先级' },
      operations: [{ kind: 'update', issueId: issueId, expectedVersion: version, patch: { priority: 'urgent' } }],
    },
  }, undefined, timeout));

  // 计划生成后事项被别处改过：应用时报冲突且不写库。
  f.handle.sqlite
    .prepare('UPDATE issues SET version = ?, title = ? WHERE id = ?')
    .run(version + 5, '已被别人改过', issueId);
  const conflicted = payload<PlanResult>(await client.callTool({
    name: 'apply_dispatch_plan', arguments: { planId: planned.id },
  }, undefined, timeout));
  assert.equal(conflicted.state, 'failed');
  assert.equal(conflicted.results[0]!.status, 'conflict');
  assert.equal(conflicted.results[0]!.currentVersion, version + 5);
  const untouched = f.handle.sqlite
    .prepare('SELECT priority FROM issues WHERE id = ?')
    .get(issueId) as { priority: string };
  assert.equal(untouched.priority, 'none', '冲突时不得写入');

  // 重算：带当前版本重新提交，可正常应用。
  const recomputed = payload<PlanResult>(await client.callTool({
    name: 'plan_issue_dispatch',
    arguments: {
      teamId: team.id,
      objective: { goal: '提优先级' },
      operations: [{ kind: 'update', issueId: issueId, expectedVersion: version + 5, patch: { priority: 'urgent' } }],
      recomputeOf: planned.id,
    },
  }, undefined, timeout));
  assert.notEqual(recomputed.planKey, planned.planKey);
  assert.equal(recomputed.recomputeOf, planned.id);
  const applied = payload<PlanResult>(await client.callTool({
    name: 'apply_dispatch_plan', arguments: { planId: recomputed.id },
  }, undefined, timeout));
  assert.equal(applied.state, 'applied');
  const updated = f.handle.sqlite
    .prepare('SELECT priority, version FROM issues WHERE id = ?')
    .get(issueId) as { priority: string; version: number };
  assert.equal(updated.priority, 'urgent');
  assert.equal(updated.version, version + 6);
});

test('TAN-11028：REST 入口与 MCP 共用同一计划（HTTP 验收）', async (t) => {
  const f = await fixture(t);
  const owner = await f.createUser('rest-owner@example.com', 'REST Owner');
  const team = f.teams.createTeam(owner.id, { name: 'REST Team', key: 'RST' });
  const headers = {
    'content-type': 'application/json',
    authorization: `Bearer ${owner.token}`,
    'x-daex-token': dashboardToken,
    'x-daex-team': team.id,
  };

  // 事项用 MCP 工具创建（/api/issues 的鉴权走另一套桌面令牌，不在本用例范围内）。
  const client = await f.connect(owner.token);
  const created = payload<IssueResult>(await client.callTool({
    name: 'create_issue',
    arguments: { teamId: team.id, title: 'REST 建的事项', state: 'todo' },
  }, undefined, timeout));
  assert.equal(created.identifier, 'RST-1');

  const planResponse = await fetch(`${f.origin}/api/dispatch-plans`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      teamId: team.id,
      objective: { goal: 'REST 计划' },
      operations: [{ kind: 'archive', issueId: created.identifier }],
    }),
  });
  assert.equal(planResponse.status, 201);
  const plan = (await planResponse.json()) as PlanResult;
  assert.equal(plan.state, 'planned');
  assert.equal(plan.analysis.selected.length, 1);

  const applyResponse = await fetch(`${f.origin}/api/dispatch-plans/${plan.id}/apply`, {
    method: 'POST',
    headers,
    body: '{}',
  });
  assert.equal(applyResponse.status, 200);
  const applied = (await applyResponse.json()) as PlanResult;
  assert.equal(applied.state, 'applied');

  const archivedAt = f.handle.sqlite
    .prepare('SELECT archived_at AS archivedAt FROM issues WHERE id = ?')
    .get(created.id) as { archivedAt: string | null };
  assert.notEqual(archivedAt.archivedAt, null, 'REST 应用真实落库');

  const listResponse = await fetch(`${f.origin}/api/dispatch-plans?teamId=${team.id}`, { headers });
  assert.equal(listResponse.status, 200);
  const list = (await listResponse.json()) as { items: PlanResult[] };
  assert.equal(list.items.length, 1);

  const outsider = await f.createUser('rest-outside@example.com', 'REST Outsider');
  const unauthorized = await fetch(`${f.origin}/api/dispatch-plans`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-daex-token': dashboardToken,
      'x-daex-team': team.id,
      authorization: `Bearer ${outsider.token}`,
    },
    body: JSON.stringify({ teamId: team.id, objective: { goal: '非成员' } }),
  });
  assert.equal(unauthorized.status, 403, '非团队成员不得创建计划');
});
