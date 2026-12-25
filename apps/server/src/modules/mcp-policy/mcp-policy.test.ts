import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildApp } from '../../app.ts';
import { assessToolCall, BULK_CONFIRM_THRESHOLD } from './risk.ts';
import { McpPolicyService } from './service.ts';

const AUTH = 'mcp-policy-token';

test('风险分级：只读自动放行；写入需确认；未知/危险工具二次确认', () => {
  const read = assessToolCall('list_issues', { limit: 20 });
  assert.equal(read.risk, 'read');
  assert.equal(read.needsConfirmation, false);
  assert.equal(read.needsSecondConfirm, false);
  assert.equal(read.diff.length, 0);

  const write = assessToolCall('create_issue', { teamId: 't', title: 'hi', priority: 'high' });
  assert.equal(write.risk, 'write');
  assert.equal(write.needsConfirmation, true);
  assert.equal(write.needsSecondConfirm, false);
  assert.deepEqual(
    write.diff.map((item) => item.field),
    ['title', 'priority'],
  );

  const unknown = assessToolCall('dangerous_tool', {});
  assert.equal(unknown.risk, 'danger');
  assert.equal(unknown.needsSecondConfirm, true);
});

test('Studio MCP 权限门禁：查询/截图/诊断/连通测试自动放行，建站/导入/预览/核销/构建/部署/仓库写入需要确认', () => {
  for (const name of [
    'studio_list_templates',
    'studio_list_projects',
    'studio_get_project',
    'studio_check_env',
    'studio_get_status',
    'studio_get_errors',
    'studio_capture_preview',
    'studio_list_annotations',
    'studio_get_deploy_config',
    'studio_test_deploy',
    'studio_get_repo_status',
    'studio_get_database_config',
    'studio_test_database',
    'studio_list_database_tables',
    'studio_list_database_backups',
    'studio_prepare_database_confirm',
  ]) {
    const assessment = assessToolCall(name, {});
    assert.equal(assessment.risk, 'read', `${name} 应为只读`);
    assert.equal(assessment.needsConfirmation, false, `${name} 不应要求确认`);
  }
  for (const name of [
    'studio_create_project',
    'studio_import_project',
    'studio_delete_project',
    'studio_save_project_as_template',
    'studio_start_preview',
    'studio_stop_preview',
    'studio_resolve_annotation',
    'studio_build_project',
    'studio_configure_deploy',
    'studio_run_deploy',
    'studio_stop_deploy',
    'studio_configure_repo',
    'studio_push_repo',
    'studio_configure_database',
    'studio_init_test_database',
    'studio_query_database_rows',
    'studio_backup_database',
  ]) {
    const assessment = assessToolCall(name, { projectId: 'p1' });
    assert.equal(assessment.risk, 'write', `${name} 应为写操作`);
    assert.equal(assessment.needsConfirmation, true, `${name} 必须经过确认门禁`);
    assert.ok(
      assessment.reason.includes('Studio') ||
        assessment.reason.includes('预览') ||
        assessment.reason.includes('构建') ||
        assessment.reason.includes('核销') ||
        assessment.reason.includes('项目') ||
        assessment.reason.includes('模板') ||
        assessment.reason.includes('部署') ||
        assessment.reason.includes('仓库') ||
        assessment.reason.includes('数据库'),
    );
  }
  for (const name of ['studio_insert_database_row', 'studio_update_database_row']) {
    const assessment = assessToolCall(name, { projectId: 'p1' });
    assert.equal(assessment.risk, 'write');
    assert.equal(assessment.needsSecondConfirm, true, `${name} 必须二次确认`);
  }
  for (const name of ['studio_delete_database_row', 'studio_execute_database_sql', 'studio_delete_database_backup']) {
    const assessment = assessToolCall(name, { projectId: 'p1' });
    assert.equal(assessment.risk, 'danger');
    assert.equal(assessment.needsSecondConfirm, true, `${name} 必须二次确认`);
  }
});

test('批量阈值：影响 10 条不触发，11 条触发二次确认', () => {
  assert.equal(
    assessToolCall('set_state', {
      ids: Array.from({ length: BULK_CONFIRM_THRESHOLD }, (_, i) => `i${i}`),
    }).needsSecondConfirm,
    false,
  );
  const bulk = assessToolCall('set_state', {
    ids: Array.from({ length: BULK_CONFIRM_THRESHOLD + 1 }, (_, i) => `i${i}`),
  });
  assert.equal(bulk.needsSecondConfirm, true);
  assert.equal(bulk.affectedCount, 11);
  assert.match(bulk.reason, /批量影响 11 条/);
});

test('create_issue 未授权 → confirm；拒绝后 finalDecision=deny，再次调用仍需确认（无写入路径）', () => {
  const service = new McpPolicyService();
  const first = service.evaluate({
    tool: 'create_issue',
    args: { teamId: 't', title: 'x' },
    sessionId: 's1',
    runId: 'r1',
  });
  assert.equal(first.decision, 'confirm');
  assert.ok(first.confirmationId);

  const rejected = service.resolve(first.confirmationId!, 'rejected', 'user');
  assert.equal(rejected?.finalDecision, 'deny');
  assert.equal(rejected?.confirmation.status, 'rejected');

  const again = service.evaluate({
    tool: 'create_issue',
    args: { teamId: 't', title: 'x' },
    sessionId: 's1',
  });
  assert.equal(again.decision, 'confirm', '拒绝不产生授权，再次调用仍需确认');

  const audit = service.recent(10);
  assert.ok(audit.some((item) => item.decision === 'rejected'));
});

test('批准放行；本次会话允许只对当前会话/该工具生效，撤销后恢复确认', () => {
  const service = new McpPolicyService();
  const approved = service.evaluate({
    tool: 'create_issue',
    args: { teamId: 't', title: 'x' },
    sessionId: 's1',
  });
  assert.equal(service.resolve(approved.confirmationId!, 'approved')?.finalDecision, 'allow');

  const sessionAllow = service.evaluate({
    tool: 'update_issue',
    args: { id: 'i1', version: 1, title: 'y' },
    sessionId: 's1',
  });
  assert.equal(
    service.resolve(sessionAllow.confirmationId!, 'session_allow')?.finalDecision,
    'allow',
  );

  // 同会话同工具 → 直接 allow
  const reuse = service.evaluate({
    tool: 'update_issue',
    args: { id: 'i2', version: 1, title: 'z' },
    sessionId: 's1',
  });
  assert.equal(reuse.decision, 'allow');
  assert.match(reuse.reason ?? '', /本次会话已允许/);

  // 其它会话不共享授权
  const otherSession = service.evaluate({
    tool: 'update_issue',
    args: { id: 'i3', version: 1, title: 'q' },
    sessionId: 's2',
  });
  assert.equal(otherSession.decision, 'confirm');

  assert.equal(service.revokeSession('s1'), 1);
  assert.equal(service.listGrants('s1').length, 0);
  const afterRevoke = service.evaluate({
    tool: 'update_issue',
    args: { id: 'i4', version: 1, title: 'w' },
    sessionId: 's1',
  });
  assert.equal(afterRevoke.decision, 'confirm', '撤销后需要重新确认');
});

test('超时：pending 超过超时时间按 expired 拒绝，不能事后批准', () => {
  let now = new Date('2026-11-27T00:00:00.000Z');
  const service = new McpPolicyService({ confirmationTimeoutMs: 1_000, now: () => now });
  const created = service.evaluate({
    tool: 'create_issue',
    args: { teamId: 't', title: 'x' },
    sessionId: 's1',
  });
  assert.equal(created.decision, 'confirm');

  now = new Date('2026-11-27T00:00:02.000Z');
  const result = service.resolve(created.confirmationId!, 'approved');
  assert.equal(result?.finalDecision, 'deny', '超时后批准应无效');
  assert.equal(result?.confirmation.status, 'expired');
  assert.equal(service.listPending('s1').length, 0);
  assert.ok(service.recent(10).some((item) => item.decision === 'expired'));
});

test('HTTP：evaluate → confirm → 批准/拒绝；撤销与最近操作可查', async (t) => {
  const app = buildApp({ env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent' } });
  t.after(async () => app.close());
  const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };

  const evaluate = await app.inject({
    method: 'POST',
    url: '/api/mcp-policy/evaluate',
    headers,
    payload: {
      tool: 'create_issue',
      args: { teamId: 't', title: 'x' },
      sessionId: 's-http',
      runId: 'r-http',
    },
  });
  assert.equal(evaluate.statusCode, 200, evaluate.body);
  const body = evaluate.json() as {
    decision: string;
    confirmationId: string;
    assessment: { affectedCount: number; diff: unknown[] };
  };
  assert.equal(body.decision, 'confirm');
  assert.equal(body.assessment.affectedCount, 1);
  assert.ok(body.assessment.diff.length > 0);

  const pending = await app.inject({
    method: 'GET',
    url: '/api/mcp-policy/confirmations?sessionId=s-http',
    headers,
  });
  assert.equal((pending.json().items as unknown[]).length, 1);

  const reject = await app.inject({
    method: 'POST',
    url: `/api/mcp-policy/confirmations/${body.confirmationId}/decision`,
    headers,
    payload: { decision: 'rejected' },
  });
  assert.equal(reject.statusCode, 200, reject.body);
  assert.equal(reject.json().finalDecision, 'deny');

  const recent = await app.inject({
    method: 'GET',
    url: '/api/mcp-policy/recent?sessionId=s-http',
    headers,
  });
  assert.ok(
    (recent.json().items as unknown[]).some(
      (item) => (item as { decision: string }).decision === 'rejected',
    ),
  );

  const revoke = await app.inject({
    method: 'POST',
    url: '/api/mcp-policy/sessions/s-http/revoke',
    headers: { 'x-daex-token': AUTH },
  });
  assert.equal(revoke.statusCode, 200);
});

test('审计落盘：evaluate 后 JSONL 追加，重启（新实例）仍可追溯', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-audit-'));
  const logPath = join(dir, 'audit.jsonl');
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows 句柄未释放 */
    }
  });

  const service = new McpPolicyService({ auditLogPath: logPath });
  service.evaluate({ tool: 'list_issues', args: {}, sessionId: 's1' });

  const lines = readFileSync(logPath, 'utf8').trim().split('\n');
  assert.ok(lines.length >= 1, '应写入至少一条审计');
  const entry = JSON.parse(lines[0]!) as { tool: string; decision: string; at: string };
  assert.equal(entry.tool, 'list_issues');
  assert.ok(entry.at);

  // 新实例仍能读到文件（进程内内存清空不影响落盘）
  const reopened = readFileSync(logPath, 'utf8');
  assert.match(reopened, /list_issues/);
});

test('批准后重放：同 confirmationId + 同参数放行一次；换参数/重复重放重新确认', () => {
  const service = new McpPolicyService();
  const args = { teamId: 't', title: '重放测试' };
  const first = service.evaluate({ tool: 'create_issue', args, sessionId: 'sess-replay' });
  assert.equal(first.decision, 'confirm');
  assert.ok(first.confirmationId);

  service.resolve(first.confirmationId!, 'approved', 'user');

  // 同参数 + 同确认单 → 放行（且只放行一次）
  const replay = service.evaluate({
    tool: 'create_issue',
    args,
    sessionId: 'sess-replay',
    confirmationId: first.confirmationId,
  });
  assert.equal(replay.decision, 'allow');
  assert.match(replay.reason ?? '', /重放/);

  const secondReplay = service.evaluate({
    tool: 'create_issue',
    args,
    sessionId: 'sess-replay',
    confirmationId: first.confirmationId,
  });
  assert.equal(secondReplay.decision, 'confirm', '同一确认单只能消费一次');
  assert.notEqual(secondReplay.confirmationId, first.confirmationId);

  // 换参数 → 不允许复用批准
  const otherArgs = { teamId: 't', title: '换了标题' };
  const next = service.evaluate({
    tool: 'create_issue',
    args: otherArgs,
    sessionId: 'sess-replay',
  });
  const changed = service.evaluate({
    tool: 'create_issue',
    args: { ...otherArgs, title: '又被改' },
    sessionId: 'sess-replay',
    confirmationId: next.confirmationId!,
  });
  assert.equal(changed.decision, 'confirm', '参数不一致时不得重放');

  // 跨会话也不能复用
  const otherSession = service.evaluate({
    tool: 'create_issue',
    args,
    sessionId: 'sess-other',
    confirmationId: first.confirmationId,
  });
  assert.equal(otherSession.decision, 'confirm');
});

test('GET 确认单按 sessionId 隔离：其它会话拿同一 id 返回 404', async (t) => {
  const app = buildApp({ env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent' } });
  t.after(async () => app.close());
  const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };

  const evaluated = await app.inject({
    method: 'POST',
    url: '/api/mcp-policy/evaluate',
    headers,
    payload: {
      tool: 'create_issue',
      args: { teamId: 't', title: '会话隔离' },
      sessionId: 'session-owner',
    },
  });
  assert.equal(evaluated.statusCode, 200, evaluated.body);
  const id = evaluated.json().confirmationId as string;

  const own = await app.inject({
    method: 'GET',
    url: `/api/mcp-policy/confirmations/${id}?sessionId=session-owner`,
    headers,
  });
  assert.equal(own.statusCode, 200);

  const other = await app.inject({
    method: 'GET',
    url: `/api/mcp-policy/confirmations/${id}?sessionId=session-other`,
    headers,
  });
  assert.equal(other.statusCode, 404, other.body);
});

test('重放拒绝跨会话：approved 确认单换 sessionId 不能放行', () => {
  const service = new McpPolicyService();
  const args = { teamId: 't', title: '跨会话重放' };
  const created = service.evaluate({ tool: 'create_issue', args, sessionId: 'sess-a' });
  assert.ok(created.confirmationId);
  service.resolve(created.confirmationId!, 'approved', 'user');

  // 同会话同参数 → 放行
  const own = service.evaluate({
    tool: 'create_issue',
    args,
    sessionId: 'sess-a',
    confirmationId: created.confirmationId,
  });
  assert.equal(own.decision, 'allow');

  // 另一会话拿同一 id/参数 → 不允许（重新确认）
  const foreign = service.evaluate({
    tool: 'create_issue',
    args,
    sessionId: 'sess-b',
    confirmationId: created.confirmationId,
  });
  assert.equal(foreign.decision, 'confirm', '确认单不能跨会话重放');
});
