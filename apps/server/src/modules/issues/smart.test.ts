import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { DAXE_MCP_GUIDE, issueScales, planGraph, checkIssuePlan } from '@daex/core/mcp-guide';
import { openDatabase, closeDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { registerErrorHandling } from '../../http/errors.ts';
import { TeamsService } from '../teams/service.ts';
import { AuthService } from '../auth/service.ts';
import { IssueService } from './service.ts';
import { draftPrompt, inferModelTier, registerSmartIssues, validateDraft } from './smart.ts';

function row(title: string, dependsOn: number[] = []) {
  return { title, development: '实现' + title, acceptance: '验收' + title, tests: '验证' + title,
    dependsOn, milestone: '交付', candidate: 1, reason: '适合此任务' };
}
test('六档范围、跨阶段规划与候选限制', () => {
  for (const { min, max, id, name } of issueScales) {
    assert.ok(DAXE_MCP_GUIDE.content.includes(name));
    const issues = Array.from({ length: max }, (_, n) => ({ ...row(String(n)), milestone: String(n % 2) }));
    checkIssuePlan({ size: id, issues: issues.slice(0, min) });
    checkIssuePlan({ size: id, issues });
    assert.throws(() => checkIssuePlan({ size: id, issues: [...issues, row('extra')] }));
    assert.throws(() => checkIssuePlan({ size: id, issues: issues.slice(0, min - 1) }));
  }
  assert.throws(() => checkIssuePlan({ size: 'product', issues: Array.from({ length: 8 }, (_, i) => row(String(i))) }));
  assert.throws(() => validateDraft({ size: 'local', issues: [row('修复')] }, 0));
  assert.throws(() => validateDraft({ size: 'local', issues: [{ ...row('修复'), candidate: 2 }] }, 1));
  assert.throws(() => validateDraft({ size: 'local', issues: [row('修复')] }, 1, 'flow'));
});
test('并行分组、消除冗余依赖并拒绝循环与越界', () => {
  assert.deepEqual(planGraph([row('收尾', [2,3,4,2]), row('分支', [4]), row('并行'), row('基础')]),
    { waves: [3,2,1,1], direct: [[2,3],[4],[],[]] });
  assert.throws(() => planGraph([row('a', [2]), row('b', [1])]), /循环/);
  assert.throws(() => planGraph([row('a', [2])]), /不存在/);
});

test('草案不落库，确认复用里程碑、写入推荐和真实依赖，重试幂等，失败整批回滚', async t => {
  const db = openDatabase(':memory:');
  migrateDatabase(db);
  const app = Fastify();
  t.after(async () => { await app.close(); closeDatabase(db); });
  const auth = new AuthService(db, { secret: 'test-smart-issues-secret-0123456789' });
  const user = { email: 'smart@example.com', password: 'smart-issue-test-123' };
  await auth.syncCentralIdentity({ ...user, emailVerified: true, name: 'Owner' });
  const owner = (await auth.login(user)).user.id;
  const team = new TeamsService(db).createTeam(owner, { name: 'Smart', key: 'SMA' });
  db.sqlite.prepare('INSERT INTO projects (id,name,slug,team_id) VALUES (?,?,?,?)').run('pr','项目','smart',team.id);
  const plan = { size: 'flow', issues: [row('接口'), row('客户端', [1]), row('服务端', [1])] };
  const prompts: string[] = [];
  registerSmartIssues(app, {
    db: () => db, issues: () => new IssueService(db), authorize: () => owner, desktop: () => true,
    catalog: async () => ({ name: '智能体', models: [{ id: 'm', label: 'Flash' }] }),
    draft: async (_team, _owner, input) => {
      prompts.push(input.prompt);
      return '~~~json\n' + JSON.stringify(plan) + '\n~~~';
    },
  });
  const path = '/api/smart-issues/' + team.id;
  const post = (suffix: string, payload: Record<string, unknown>) => app.inject({ method: 'POST', url: path + suffix, payload });
  const base = { projectId: 'pr', candidates: [{ agentId: 'a', model: 'm' }] };
  const input = { ...base, agentId: 'p', model: 'plan', requirement: '改进流程', size: 'auto' };
  assert.equal((await app.inject(path)).json().projects[0].id, 'pr');
  for (const strategy of ['fast', 'economy', 'standard', undefined]) {
    const preview = await post('/preview', { ...input, strategy });
    assert.equal(preview.statusCode, 200, preview.body);
    assert.deepEqual(preview.json().plan, plan);
  }
  assert.match(prompts[0]!, /本次选择更快速度/);
  assert.match(prompts[1]!, /本次选择更省 Token/);
  assert.match(prompts[2]!, /本次选择标准策略/);
  assert.equal(prompts[2], prompts[3]);
  db.sqlite.prepare("UPDATE projects SET description='项目上下文样例' WHERE id='pr'").run();
  for (const detailMode of ['detailed', 'standard']) {
    assert.equal((await post('/preview', { ...input, detailMode })).statusCode, 200);
  }
  assert.match(prompts[3]!, /细节模式/);
  assert.match(prompts[4]!, /接口约定[\s\S]*输入样例[\s\S]*项目上下文样例/);
  assert.doesNotMatch(prompts[5]!, /细节模式|项目上下文样例/);
  assert.equal(prompts[3]!.replace(/细节模式：[\s\S]*?(?=只返回一个 JSON 对象)/, ''), prompts[5]);
  assert.equal(db.sqlite.prepare('SELECT * FROM issues').all().length, 0);
  const body = { ...base, plan, requestId: randomUUID() };
  const receipt = await post('/confirm', body);
  assert.equal(receipt.statusCode, 200, receipt.body);
  assert.deepEqual((await post('/confirm', body)).json(), receipt.json());
  const rows = db.sqlite.prepare('SELECT description, milestone_id FROM issues').all() as { description: string; milestone_id: string }[];
  assert.equal(rows.length, 3);
  assert.ok(rows.every(r => r.milestone_id && r.milestone_id === rows[0]!.milestone_id && r.description.includes('智能体 · Flash')));
  const edges = db.sqlite.prepare('SELECT issue_id, related_issue_id FROM issue_relations').all() as { issue_id: string }[];
  assert.equal(edges.length, 2);
  assert.ok(edges.every(r => r.issue_id === receipt.json().items[0].id));
  db.sqlite.prepare("UPDATE milestones SET state='done' WHERE project_id='pr'").run();
  const failed = await post('/confirm', { ...body, requestId: randomUUID(),
    plan: { ...plan, issues: [{ ...row('new'), milestone: '新里程碑' }, ...plan.issues] } });
  assert.ok(failed.statusCode >= 400);
  assert.equal(db.sqlite.prepare('SELECT * FROM milestones').all().length, 1);
  assert.equal(db.sqlite.prepare('SELECT * FROM issues').all().length, 3);
});

test('支持新建项目预览与原子确认，以及文档/图片附件解析与清理', async t => {
  const db = openDatabase(':memory:');
  migrateDatabase(db);
  const app = Fastify();
  t.after(async () => { await app.close(); closeDatabase(db); });
  const auth = new AuthService(db, { secret: 'test-smart-new-proj-secret-0123456789' });
  const user = { email: 'smart2@example.com', password: 'smart-issue-test-123' };
  await auth.syncCentralIdentity({ ...user, emailVerified: true, name: 'Owner' });
  const owner = (await auth.login(user)).user.id;
  const team = new TeamsService(db).createTeam(owner, { name: 'SmartNew', key: 'SMN' });
  const plan = { size: 'single', issues: [row('初始化项目', []), row('实现核心能力', [1])] };
  const prompts: string[] = [];
  registerSmartIssues(app, {
    db: () => db, issues: () => new IssueService(db), authorize: () => owner, desktop: () => true,
    catalog: async () => ({ name: '智能体', models: [{ id: 'm', label: 'Flash' }] }),
    draft: async (_team, _owner, input) => {
      prompts.push(input.prompt);
      return JSON.stringify(plan);
    },
  });
  const path = '/api/smart-issues/' + team.id;
  const post = (suffix: string, payload: Record<string, unknown>) => app.inject({ method: 'POST', url: path + suffix, payload });

  // 仅上传文档与图片附件（无文本需求）+ 新建项目预览
  const mdBase64 = Buffer.from('# PRD 文档\n支持移动端扫码登录与离线缓存', 'utf8').toString('base64');
  const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
  const previewRes = await post('/preview', {
    newProject: { name: '全新移动端项目', description: 'Android + 服务端协同' },
    candidates: [{ agentId: 'a', model: 'm' }],
    agentId: 'p',
    model: 'plan',
    requirement: '',
    attachments: [
      { name: 'prd.md', mimeType: 'text/markdown', base64: mdBase64 },
      { name: 'ui.png', mimeType: 'image/png', base64: pngBase64 },
    ],
    size: 'auto',
    strategy: 'standard',
  });
  assert.equal(previewRes.statusCode, 200, previewRes.body);
  assert.equal(db.sqlite.prepare('SELECT * FROM projects').all().length, 0, '预览阶段不能新建项目');
  assert.match(prompts[0]!, /全新移动端项目/);
  assert.match(prompts[0]!, /支持移动端扫码登录与离线缓存/);
  assert.match(prompts[0]!, /ui\.png/);

  // 确认创建：原子新建项目 + 事项 + 幂等重试
  const confirmPayload = {
    newProject: { name: '全新移动端项目', description: 'Android + 服务端协同' },
    candidates: [{ agentId: 'a', model: 'm' }],
    plan,
    requestId: randomUUID(),
  };
  const first = await post('/confirm', confirmPayload);
  assert.equal(first.statusCode, 200, first.body);
  const body = first.json();
  assert.equal(body.project.created, true);
  assert.equal(body.project.name, '全新移动端项目');
  assert.equal(body.items.length, 2);
  assert.deepEqual((await post('/confirm', confirmPayload)).json(), body);
  assert.equal(db.sqlite.prepare('SELECT * FROM projects').all().length, 1);
  assert.equal(db.sqlite.prepare('SELECT * FROM issues').all().length, 2);
});

test('适配器抛出非 AppError / 超时 / 非 JSON 时返回结构化错误而非 500', async t => {
  const db = openDatabase(':memory:');
  migrateDatabase(db);
  const app = Fastify();
  registerErrorHandling(app);
  t.after(async () => { await app.close(); closeDatabase(db); });
  const auth = new AuthService(db, { secret: 'test-smart-err-secret-01234567890123' });
  const user = { email: 'smart-err@example.com', password: 'smart-issue-test-123' };
  await auth.syncCentralIdentity({ ...user, emailVerified: true, name: 'Owner' });
  const owner = (await auth.login(user)).user.id;
  const team = new TeamsService(db).createTeam(owner, { name: 'SmartErr', key: 'SME' });
  db.sqlite.prepare('INSERT INTO projects (id,name,slug,team_id) VALUES (?,?,?,?)').run('pr', '项目', 'smart-err', team.id);

  let mode: 'no-receipt' | 'timeout' | 'bad-json' = 'no-receipt';
  registerSmartIssues(app, {
    db: () => db, issues: () => new IssueService(db), authorize: () => owner, desktop: () => true,
    catalog: async () => ({ name: 'AntiGravity', models: [{ id: 'm', label: 'Hydrogen' }] }),
    draft: async (_team, _owner, input) => {
      input.onSession?.('sess-err-1');
      input.onDelta?.('已完成初步分析，正在整理输出…');
      if (mode === 'no-receipt') throw new Error('未收到可核实的会话回执');
      if (mode === 'timeout') {
        const err = new Error('请求超时');
        err.name = 'TimeoutError';
        throw err;
      }
      return '这不是合法 JSON 输出';
    },
  });

  const path = '/api/smart-issues/' + team.id;
  const basePayload = {
    projectId: 'pr',
    candidates: [{ agentId: 'a', model: 'm' }],
    agentId: 'a',
    model: 'm',
    requirement: '测试异常处理',
    size: 'auto',
    strategy: 'standard',
  };

  mode = 'no-receipt';
  const r1 = await app.inject({ method: 'POST', url: path + '/preview', payload: basePayload });
  assert.equal(r1.statusCode, 409, r1.body);
  const b1 = r1.json();
  assert.equal(b1.error.code, 'CONFLICT');
  assert.match(b1.error.message, /会话回执/);
  assert.equal(b1.error.details.code, 'NO_RECEIPT');
  assert.equal(b1.error.details.sessionId, 'sess-err-1');
  assert.match(b1.error.details.tailOutput, /已完成初步分析/);

  mode = 'timeout';
  const r2 = await app.inject({ method: 'POST', url: path + '/preview', payload: basePayload });
  assert.equal(r2.statusCode, 503, r2.body);
  assert.equal(r2.json().error.details.code, 'TIMEOUT');

  mode = 'bad-json';
  const r3 = await app.inject({ method: 'POST', url: path + '/preview', payload: basePayload });
  assert.equal(r3.statusCode, 400, r3.body);
  assert.equal(r3.json().error.details.code, 'INVALID_JSON');
  assert.match(r3.json().error.details.tailOutput, /这不是合法 JSON 输出/);

  // 后台任务模式同样返回结构化错误而非 500
  mode = 'no-receipt';
  const created = await app.inject({ method: 'POST', url: path + '/preview-jobs', payload: basePayload });
  assert.equal(created.statusCode, 202, created.body);
  const { jobId } = created.json() as { jobId: string };
  await new Promise(r => setTimeout(r, 40));
  const polled = await app.inject({ method: 'GET', url: `${path}/preview-jobs/${jobId}` });
  assert.equal(polled.statusCode, 200);
  const job = polled.json();
  assert.equal(job.status, 'failed');
  assert.equal(job.error.code, 'NO_RECEIPT');
  assert.equal(job.error.sessionId, 'sess-err-1');
  assert.match(job.error.tailOutput, /已完成初步分析/);
});

test('后台 preview-jobs SSE 实时推送、客户端断连不中断、重连补推与显式取消', async t => {
  const db = openDatabase(':memory:');
  migrateDatabase(db);
  const app = Fastify();
  registerErrorHandling(app);
  t.after(async () => { await app.close(); closeDatabase(db); });
  const auth = new AuthService(db, { secret: 'test-smart-sse-secret-01234567890123' });
  const user = { email: 'smart-sse@example.com', password: 'smart-issue-test-123' };
  await auth.syncCentralIdentity({ ...user, emailVerified: true, name: 'Owner' });
  const owner = (await auth.login(user)).user.id;
  const team = new TeamsService(db).createTeam(owner, { name: 'SmartSSE', key: 'SMS' });
  db.sqlite.prepare('INSERT INTO projects (id,name,slug,team_id) VALUES (?,?,?,?)').run('pr', '项目', 'smart-sse', team.id);
  const plan = { size: 'local', issues: [row('修复连接池')] };

  let releaseSecondTurn!: () => void;
  let cancelObserved = false;
  let runCount = 0;
  registerSmartIssues(app, {
    db: () => db, issues: () => new IssueService(db), authorize: () => owner, desktop: () => true,
    catalog: async () => ({ name: 'AntiGravity', models: [{ id: 'm', label: 'Hydrogen' }] }),
    draft: async (_team, _owner, input, signal) => {
      runCount += 1;
      input.onSession?.(`sess-live-${runCount}`);
      input.onAccepted?.();
      input.onProgress?.({ kind: 'thinking', detail: '正在核对需求与模块边界' });
      input.onProgress?.({ kind: 'tool', detail: 'read_file (running)' });
      input.onProgress?.({ kind: 'tool', detail: 'read_file (done)' });
      input.onDelta?.('拟拆分为 1 个局部改进事项');
      if (runCount === 1) {
        await new Promise<void>(resolve => { releaseSecondTurn = resolve; });
        assert.equal(signal.aborted, false, '客户端断开 SSE 连接不应取消后台任务');
        return JSON.stringify(plan);
      }
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          cancelObserved = true;
          reject(new Error('已取消'));
        }, { once: true });
      });
      return '';
    },
  });

  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `${address}/api/smart-issues/${team.id}`;
  const payload = {
    projectId: 'pr',
    candidates: [{ agentId: 'a', model: 'm' }],
    agentId: 'a',
    model: 'm',
    requirement: '实现后台 SSE 流',
    size: 'local',
    strategy: 'standard',
  };

  // 1) 创建任务并连上 SSE，收到增量后主动断开客户端连接
  const createRes = await fetch(`${base}/preview-jobs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  assert.equal(createRes.status, 202);
  const { jobId } = (await createRes.json()) as { jobId: string };

  const streamCtl = new AbortController();
  const sseRes = await fetch(`${base}/preview-jobs/${jobId}/stream`, { signal: streamCtl.signal });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body!.getReader();
  const decoder = new TextDecoder();
  let receivedText = '';
  while (!receivedText.includes('"type":"delta"')) {
    const chunk = await reader.read();
    if (chunk.done) break;
    receivedText += decoder.decode(chunk.value, { stream: true });
  }
  assert.match(receivedText, /"type":"thinking"/);
  assert.match(receivedText, /"type":"tool"/);
  assert.match(receivedText, /"type":"delta"/);
  streamCtl.abort();

  // 2) 放行后台任务完成后，直接查询任务状态与重连 SSE（afterSeq=0）均可拿到终态草案
  releaseSecondTurn();
  await new Promise(r => setTimeout(r, 40));
  const statusRes = await fetch(`${base}/preview-jobs/${jobId}`);
  assert.equal(statusRes.status, 200);
  const snapshot = (await statusRes.json()) as { status: string; result?: { plan: typeof plan }; sessionId?: string };
  assert.equal(snapshot.status, 'succeeded');
  assert.equal(snapshot.sessionId, 'sess-live-1');
  assert.deepEqual(snapshot.result?.plan, plan);

  const replayRes = await fetch(`${base}/preview-jobs/${jobId}/stream?afterSeq=2`);
  const replayBody = await replayRes.text();
  assert.match(replayBody, /"type":"done"/);

  // 3) 显式取消才会中止后台任务
  const createRes2 = await fetch(`${base}/preview-jobs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const { jobId: jobId2 } = (await createRes2.json()) as { jobId: string };
  await new Promise(r => setTimeout(r, 20));
  const cancelRes = await fetch(`${base}/preview-jobs/${jobId2}/cancel`, { method: 'POST', body: '{}' });
  assert.equal(cancelRes.status, 200);
  assert.equal(cancelObserved, true);
  const statusRes2 = await fetch(`${base}/preview-jobs/${jobId2}`);
  assert.equal(((await statusRes2.json()) as { status: string }).status, 'cancelled');
});

test('候选模型自动注入能力档位与历史指标，提示词包含弱模型拆细/强模型合并及成本匹配规则', () => {
  assert.equal(inferModelTier('deepseek-v4-flash', 'DeepSeek-V4.1-Flash'), 'low');
  assert.equal(inferModelTier('gpt-6.3-astra', 'GPT-6.3-Astra'), 'high');
  assert.equal(inferModelTier('claude-sonnet', 'Claude Sonnet'), 'high');
  assert.equal(inferModelTier('custom-model', 'Custom Balanced'), 'medium');

  const prompt = draftPrompt(
    {
      agentId: 'a1',
      model: 'gpt-6.3-astra',
      requirement: '实现审批流与审计日志',
      detailMode: 'standard',
      attachments: [],
      size: 'auto',
      strategy: 'standard',
      candidates: [],
    },
    'daxe',
    ['M1'],
    [
      {
        agentId: 'a1',
        model: 'gpt-6.3-astra',
        name: 'Codex',
        label: 'GPT-6.3-Astra',
        tier: 'high',
        metrics: { completedCount: 20, firstPassRate: 0.95, avgMinutes: 8.5, avgCostYuan: 1.8 },
      },
      {
        agentId: 'a2',
        model: 'deepseek-v4-flash',
        name: 'DSH',
        label: 'DeepSeek-V4.1-Flash',
        tier: 'low',
        metrics: { completedCount: 50, firstPassRate: 0.86, avgMinutes: 10.2, avgCostYuan: 0.25 },
      },
    ],
  );
  assert.match(prompt, /弱模型自动拆细/);
  assert.match(prompt, /强模型允许合并大项/);
  assert.match(prompt, /firstPassRate/);
  assert.match(prompt, /"tier":"high"/);
  assert.match(prompt, /"tier":"low"/);
});
