import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import Fastify from 'fastify';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { PolicyEngine } from './engine.ts';
import { registerPolicyRoutes } from './routes.ts';
import { PolicyService } from './service.ts';

function tempDb(t: TestContext): { handle: DbHandle; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'daex-policy-'));
  const path = join(dir, 'daex.db');
  const handle = openDatabase(path);
  migrateDatabase(handle);
  t.after(() => closeDatabase(handle));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return { handle, path };
}

function service(t: TestContext, workspaceRoot = process.cwd()): PolicyService {
  const { handle } = tempDb(t);
  return new PolicyService(handle, { engine: new PolicyEngine({ workspaceRoot }) });
}

test('默认策略：rm -rf 与 git push --force 是 ask，拒绝后终止', (t) => {
  const policy = service(t, '/workspace/demo');
  const actor = { type: 'agent' as const, id: 'agent-1' };

  const rm = policy.check({ kind: 'command', value: 'rm -rf build' }, { actor });
  assert.equal(rm.decision, 'ask');
  assert.equal(rm.ruleId, 'danger-rm-rf');
  assert.ok(rm.approvalId, 'ask 必须生成审批单');

  // 拒绝 → 最终 deny（调用方据此终止 run）
  const decided = policy.resolveApproval(rm.approvalId!, 'rejected', { type: 'user', id: 'u1' });
  assert.equal(decided?.finalDecision, 'deny');
  assert.equal(decided?.approval.status, 'rejected');

  const push = policy.check({ kind: 'command', value: 'git push --force origin dev' }, { actor });
  assert.equal(push.decision, 'ask');
  assert.equal(push.ruleId, 'danger-git-push-force');

  // 普通命令直接放行
  const ok = policy.check({ kind: 'command', value: 'pnpm test' }, { actor });
  assert.equal(ok.decision, 'allow');
});

test('越界路径写入 deny 且报错可读；工作区内写入放行', (t) => {
  const policy = service(t, '/workspace/demo');
  const actor = { type: 'agent' as const, id: 'agent-1' };

  const escape = policy.check({ kind: 'path', value: '../outside/secret.txt' }, { actor });
  assert.equal(escape.decision, 'deny');
  assert.equal(escape.ruleId, 'workspace-boundary');
  assert.match(escape.reason, /越界路径写入被拒绝/);

  const absolute = policy.check({ kind: 'path', value: '/etc/passwd' }, { actor });
  assert.equal(absolute.decision, 'deny');

  const inside = policy.check({ kind: 'path', value: 'src/index.ts' }, { actor });
  assert.equal(inside.decision, 'allow', '工作区内写入属于沙箱范围，默认放行');

  const readOnly = policy.check({ kind: 'path', value: 'src/index.ts', readOnly: true }, { actor });
  assert.equal(readOnly.decision, 'allow');

  const envWrite = policy.check({ kind: 'path', value: '.env' }, { actor });
  assert.equal(envWrite.decision, 'deny');
});

test('运行前静态检查：有 deny 整体拒绝；有 ask 整体待批', (t) => {
  const policy = service(t, '/workspace/demo');
  const actor = { type: 'agent' as const, id: 'agent-1' };

  const denied = policy.checkPlan(
    [
      { kind: 'command', value: 'pnpm test' },
      { kind: 'path', value: '../../etc/hosts' },
    ],
    { actor, runId: 'run-1' },
  );
  assert.equal(denied.decision, 'deny');

  const asked = policy.checkPlan(
    [
      { kind: 'command', value: 'pnpm test' },
      { kind: 'command', value: 'rm -rf node_modules' },
    ],
    { actor, runId: 'run-1' },
  );
  assert.equal(asked.decision, 'ask');

  const allowed = policy.checkPlan([{ kind: 'command', value: 'pnpm lint' }], { actor });
  assert.equal(allowed.decision, 'allow');
});

test('本次会话允许：同规则后续自动放行，但仍留审计', (t) => {
  const policy = service(t, '/workspace/demo');
  const actor = { type: 'agent' as const, id: 'agent-1' };

  const first = policy.check({ kind: 'command', value: 'rm -rf dist' }, { actor, runId: 'run-2' });
  assert.equal(first.decision, 'ask');
  const resolved = policy.resolveApproval(first.approvalId!, 'session_allow', { type: 'user', id: 'u1' });
  assert.equal(resolved?.finalDecision, 'allow');

  const second = policy.check({ kind: 'command', value: 'rm -rf coverage' }, { actor, runId: 'run-2' });
  assert.equal(second.decision, 'allow', '本次会话应自动放行同规则');
  assert.equal(second.approvalId, null);

  const audit = policy.auditForRun('run-2');
  assert.ok(audit.some((entry) => entry.decision === 'ask'));
  assert.ok(audit.some((entry) => entry.decision === 'session_allow'));
});

test('审批超时默认拒绝，并写 timeout 审计', (t) => {
  const { handle } = tempDb(t);
  const policy = new PolicyService(handle, {
    engine: new PolicyEngine({ workspaceRoot: '/workspace/demo', approvalTimeoutMs: 1_000 }),
  });
  // 用可控时钟：直接改 store 的 now 不方便，这里用「等 1.1s」之外的稳妥方式——
  // 通过检查 expiresAt 已过期来触发：把 timeoutMs 设为 0 后立刻 expire。
  const actor = { type: 'agent' as const, id: 'agent-1' };
  const ask = policy.check({ kind: 'command', value: 'rm -rf tmp' }, { actor, runId: 'run-3' });
  assert.equal(ask.decision, 'ask');

  // 手动把过期时间改到过去，模拟超时
  handle.sqlite.prepare("UPDATE approvals SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(ask.approvalId!);
  const expired = policy.expireStale();
  assert.equal(expired.length, 1);
  assert.equal(expired[0]?.status, 'timeout');

  const decision = policy.resolveApproval(ask.approvalId!, 'approved', { type: 'user', id: 'u1' });
  assert.equal(decision?.finalDecision, 'deny', '超时后即使批准也按拒绝处理');

  const audit = policy.auditForRun('run-3');
  assert.ok(audit.some((entry) => entry.decision === 'timeout'));
});

test('审计可按 run 查询，且记录谁/什么/结果', (t) => {
  const policy = service(t, '/workspace/demo');
  const actor = { type: 'agent' as const, id: 'agent-7' };
  policy.check({ kind: 'command', value: 'npm publish' }, { actor, runId: 'run-9' });
  policy.check({ kind: 'command', value: 'pnpm test' }, { actor, runId: 'run-9' });
  policy.check({ kind: 'command', value: 'pnpm test' }, { actor, runId: 'run-other' });

  const audit = policy.auditForRun('run-9');
  assert.equal(audit.length, 2);
  assert.equal(audit[0]?.actorId, 'agent-7');
  assert.equal(audit[0]?.target, 'npm publish');
  assert.equal(audit[0]?.decision, 'ask');
  assert.equal(audit[1]?.decision, 'allow');
  assert.equal(policy.auditForRun('run-other').length, 1);
});
test('HTTP：check → 待批 → 决策 → run 审计全链路', async (t) => {
  const { handle } = tempDb(t);
  const service = new PolicyService(handle, {
    engine: new PolicyEngine({ workspaceRoot: '/workspace/demo' }),
  });
  const app = Fastify({ logger: false });
  registerPolicyRoutes(app, { service: () => service });

  try {
    const asked = await app.inject({
      method: 'POST',
      url: '/api/policy/check',
      payload: { kind: 'command', value: 'rm -rf build', runId: 'run-http', actorId: 'agent-1' },
    });
    assert.equal(asked.statusCode, 200, asked.body);
    const askedBody = asked.json() as { decision: string; approvalId: string; ruleId: string };
    assert.equal(askedBody.decision, 'ask');
    assert.equal(askedBody.ruleId, 'danger-rm-rf');

    const pending = await app.inject({ method: 'GET', url: '/api/policy/approvals?runId=run-http' });
    assert.equal((pending.json() as { total: number }).total, 1);

    const decision = await app.inject({
      method: 'POST',
      url: `/api/policy/approvals/${askedBody.approvalId}/decision`,
      payload: { decision: 'approved', actorId: 'u1' },
    });
    assert.equal(decision.statusCode, 200, decision.body);
    assert.equal((decision.json() as { finalDecision: string }).finalDecision, 'allow');

    const audit = await app.inject({ method: 'GET', url: '/api/runs/run-http/audit' });
    const items = (audit.json() as { items: Array<{ decision: string }> }).items;
    assert.deepEqual(
      items.map((item) => item.decision),
      ['ask', 'approved'],
    );

    // 越界路径走 HTTP 也必须 deny
    const denied = await app.inject({
      method: 'POST',
      url: '/api/policy/check',
      payload: { kind: 'path', value: '../outside.txt' },
    });
    assert.equal((denied.json() as { decision: string }).decision, 'deny');

    // 参数校验
    const bad = await app.inject({ method: 'POST', url: '/api/policy/check', payload: { kind: 'command' } });
    assert.equal(bad.statusCode, 400, bad.body);
  } finally {
    await app.close();
    closeDatabase(handle);
  }
});

test('符号链接逃逸：工作区内的链接指向外部时 deny', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-policy-link-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const workspace = join(dir, 'ws');
  const outside = join(dir, 'outside');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(outside, { recursive: true });
  try {
    symlinkSync(outside, join(workspace, 'link'), 'dir');
  } catch {
    t.skip('当前环境无法创建符号链接');
    return;
  }

  const { handle } = tempDb(t);
  const policy = new PolicyService(handle, {
    engine: new PolicyEngine({ workspaceRoot: workspace }),
  });
  const result = policy.check(
    { kind: 'path', value: 'link/evil.txt' },
    { actor: { type: 'agent', id: 'agent-1' } },
  );
  assert.equal(result.decision, 'deny');
  assert.match(result.reason, /符号链接越界/);
});
