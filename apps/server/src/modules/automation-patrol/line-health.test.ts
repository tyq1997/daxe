import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import Fastify from 'fastify';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { appError } from '../../http/errors.ts';
import { IssueService } from '../issues/service.ts';
import { Settings, type Runner } from './contracts.ts';
import { executionChoices } from './executor-selection.ts';
import type { PatrolExecution } from './execution.ts';
import {
  LineHealthRegistry, classifyProfileFailure, decideWorkBuddyQuotaFallback, decideWorkBuddyRoute,
  extractQuotaResetAt, lineId, maskAccountRef, maskedLineLabel, parseModelRoute,
  summarizeQuotaStatus, type LineKey,
} from './line-health.ts';
import { registerPatrolRoutes } from './routes.ts';
import { PatrolService } from './service.ts';
import { fixtureMetrics } from './capacity-fixture.test-support.ts';
import { classifyBlockerCategory } from './blocker-attribution.ts';

test('Git TLS 中断只重试仓库操作，不影响共用模型的其他任务', () => {
  const registry = new LineHealthRegistry({ now: () => new Date() });
  for (const reason of ['TLS connect error: unexpected eof while reading', 'Recv failure: Connection was reset']) {
    const error = new Error("fatal: unable to access 'https://example.org/demo.git/': " + reason);
    assert.equal(registry.recordFailure(key(), error), undefined);
    assert.equal(classifyProfileFailure(error).fault, null);
    assert.equal(classifyProfileFailure(error).classified.code, 'network-transient');
    assert.equal(classifyBlockerCategory({ reason: error.message }), 'git_repository');
  }
  assert.equal(registry.recordFailure(key(), Error('fetch failed: ECONNRESET'))?.code, 'network-transient');
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const officialModel = '["deepseek-official","deepseek-v4-1-flash"]';
const volcanoModel = '["volcengine-ark","deepseek-v4-1-flash-261017"]';

function key(overrides: Partial<LineKey> = {}): LineKey {
  return {
    teamId: 'team', agentId: 'worker', provider: 'deepseek-official', account: 'acct-1',
    model: 'deepseek-v4-1-flash', ...overrides,
  };
}

test('线路键按供应商、账号、模型隔离；限流按服务端等待冷却，成功即解除', () => {
  let now = new Date('2026-12-13T00:00:00.000Z');
  const registry = new LineHealthRegistry({ now: () => now });
  const official = key();
  const volcano = key({ provider: 'volcengine-ark', model: 'deepseek-v4-1-flash-261017' });
  const otherAccount = key({ account: 'acct-2' });

  const failed = registry.recordFailure(official, Object.assign(new Error('429 Too Many Requests'), { retryAfterMs: 90_000 }))!;
  assert.equal(failed.state, 'cooling');
  assert.equal(failed.fault, 'rate-limited');
  assert.equal(failed.until, '2026-12-13T00:01:30.000Z');
  assert.equal(registry.availability(official).available, false);
  assert.equal(registry.availability(volcano).available, true, '其他供应商线路不受影响');
  assert.equal(registry.availability(otherAccount).available, true, '其他账号线路不受影响');
  assert.equal(registry.availability(key({ agentId: 'worker-2' })).available, true, '其他智能体线路不受影响');

  // 同一账号的其他会话使用同一个键，共享冷却。
  assert.equal(lineId(official), lineId(key()));
  assert.deepEqual(registry.list('team').map(({ key: item }) => item.model), ['deepseek-v4-1-flash']);

  now = new Date('2026-12-13T00:01:29.000Z');
  assert.equal(registry.availability(official).available, false);
  now = new Date('2026-12-13T00:01:30.000Z');
  assert.deepEqual(registry.availability(official), {
    available: true, state: 'healthy', fault: 'rate-limited', code: 'rate-limited', mode: 'auto',
    probe: true, until: '2026-12-13T00:01:30.000Z',
  });

  const cleared = registry.recordSuccess(official);
  assert.equal(cleared?.fault, 'rate-limited');
  assert.equal(registry.availability(official).available, true);
  assert.deepEqual(registry.list(), []);
});

test('额度、凭据和网络线路分别冷却；凭据缺失不自动探测，额度探测次数有限', () => {
  let now = new Date('2026-12-13T00:00:00.000Z');
  const registry = new LineHealthRegistry({ now: () => now });
  const quota = key({ model: 'quota-model' });
  const credentials = key({ model: 'credential-model' });
  const network = key({ model: 'network-model' });

  const quotaFirst = registry.recordFailure(quota, new Error('免费额度已用尽，请补充额度'))!;
  assert.equal(quotaFirst.fault, 'quota-exhausted');
  assert.equal(quotaFirst.state, 'cooling');
  assert.equal(registry.availability(quota).available, false);
  now = new Date(now.getTime() + 10 * 60_000);
  assert.equal(registry.availability(quota).available, true, '冷却结束允许一次真实恢复探测');
  registry.recordFailure(quota, new Error('额度已耗尽'));
  assert.equal(registry.availability(quota).state, 'unavailable', '探测失败达到上限后转人工');
  assert.equal(registry.availability(quota).manual, true);

  registry.recordFailure(credentials, new Error('401 unauthorized: invalid api key'));
  assert.equal(registry.availability(credentials).state, 'unavailable');
  now = new Date(now.getTime() + 24 * 60 * 60_000);
  assert.equal(registry.availability(credentials).available, false, '凭据问题不会自动产生探测');

  const secret = registry.recordFailure(key({ model: 'secret-model' }),
    new Error('额度已耗尽 token=sk-abcdefgh12345678'))!;
  assert.doesNotMatch(secret.summary, /sk-abcdefgh/, '失败摘要必须脱敏');

  registry.recordFailure(network, new Error('fetch failed: ECONNRESET'));
  assert.equal(registry.availability(network).fault, 'network-transient');
  assert.equal(registry.availability(network).available, false);
  now = new Date(now.getTime() + 15_000);
  assert.equal(registry.availability(network).available, true);

  assert.equal(registry.recordFailure(key({ model: 'unknown-model' }), new Error('完全未知的执行失败')), undefined);
});

test('模型线路从供应商元组解析；官方余额不足与火山线路互不影响', () => {
  assert.deepEqual(parseModelRoute(officialModel), { provider: 'deepseek-official', model: 'deepseek-v4-1-flash' });
  assert.deepEqual(parseModelRoute('plain-model'), { provider: '', model: 'plain-model' });
  assert.deepEqual(executionChoices([
    { id: officialModel, label: 'official', efforts: [] },
    { id: volcanoModel, label: 'volcano', efforts: [] },
  ], { agentId: 'worker', model: officialModel, models: [officialModel, volcanoModel], permission: 'workspace-write' }),
  [{ model: officialModel, efforts: [] }], '显式 model 仍是唯一锁定模型');
});

test('WorkBuddy 仅免费额度不足且已授权才转付费，未授权不产生付费探测', () => {
  assert.equal(decideWorkBuddyQuotaFallback({ authorized: true, freeQuotaExhausted: true }), 'paid');
  assert.equal(decideWorkBuddyQuotaFallback({ authorized: false, freeQuotaExhausted: true }), 'block');
  assert.equal(decideWorkBuddyQuotaFallback({ authorized: true, freeQuotaExhausted: false }), 'block');
  assert.equal(decideWorkBuddyQuotaFallback({ authorized: true, freeQuotaExhausted: true, alreadyPaid: true }), 'block');

  assert.equal(decideWorkBuddyRoute({ newSession: true, paidRequested: true, freeCatalog: true,
    freeAvailable: false, paidAuthorized: false }), 'block');
  assert.equal(decideWorkBuddyRoute({ newSession: true, paidRequested: true, freeCatalog: true,
    freeAvailable: false, paidAuthorized: true }), 'paid');
  assert.equal(decideWorkBuddyRoute({ newSession: true, paidRequested: true, freeCatalog: true,
    freeAvailable: true, paidAuthorized: true }), 'free');
  assert.equal(decideWorkBuddyRoute({ newSession: true, paidRequested: false, freeRequested: true,
    freeCatalog: true, freeAvailable: false, paidAuthorized: true }), 'block', '显式锁定免费版时不静默改付费');
  assert.equal(decideWorkBuddyRoute({ newSession: true, paidRequested: true, freeCatalog: false,
    freeAvailable: true, paidAuthorized: false }), 'requested', '远程网关只有付费目录，不算付费探测');
});

async function fixture(options: {
  models: [string, string];
  locked?: boolean;
  failFirst: () => Error;
}) {
  const root = mkdtempSync(join(tmpdir(), 'daxe-line-health-'));
  const repo = join(root, 'repo');
  const remote = join(root, 'remote.git');
  git(root, 'init', '--bare', remote);
  git(root, 'init', '--initial-branch=dev', repo);
  writeFileSync(join(repo, 'README.md'), 'line health baseline');
  git(repo, 'add', 'README.md');
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'base');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', 'origin', 'dev');
  const db = openDatabase(join(root, 'test.db'));
  migrateDatabase(db);
  db.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team','线路验收','LHT')").run();
  db.sqlite.prepare("INSERT INTO projects (id,name,slug,team_id) VALUES ('project','线路','line','team')").run();
  for (const id of ['dispatcher', 'worker']) {
    db.sqlite.prepare("INSERT INTO agents (id,name,adapter_type,team_id,enabled) VALUES (?,?,'external','team',1)").run(id, id);
  }
  const issues = new IssueService(db);
  const issue = issues.create({ teamId: 'team', title: '线路健康验收', projectId: 'project', state: 'todo' });
  const workRunners: Runner[] = [];
  let workCalls = 0;
  let planCalls = 0;
  const execution: Pick<PatrolExecution, 'agent' | 'models' | 'list' | 'turn' | 'archive' | 'sessionBusy'> = {
    agent: (id) => ['dispatcher', 'worker'].includes(id) ? {
      id, name: id, adapterType: 'external', adapterConfig: '{}', command: null, args: '[]',
      cwd: null, deviceId: null, teamId: 'team', env: '{}', enabled: 1, modelRef: null,
    } : undefined,
    models: async () => ({ models: options.models.map((id) => ({ id, label: id, efforts: [] })) }),
    list: async () => [],
    sessionBusy: async () => false,
    archive: async () => undefined,
    turn: async (turn) => {
      if (turn.mode === 'resolve') {
        return {
          session: { id: 'resolve', directory: turn.directory, agentId: turn.runner.agentId },
          runner: turn.runner, output: '已核对处理说明，继续执行。',
        };
      }
      if (turn.mode === 'plan') {
        planCalls += 1;
        return {
          session: { id: 'plan-' + planCalls, directory: turn.directory, agentId: turn.runner.agentId },
          runner: turn.runner,
          output: JSON.stringify({ model: options.models[0], effort: null }),
        };
      }
      assert.equal(turn.mode, 'work');
      workCalls += 1;
      workRunners.push({ ...turn.runner });
      const session = { id: 'attempt-' + workCalls, directory: turn.directory, agentId: turn.runner.agentId };
      turn.onSession(session, turn.runner);
      if (workCalls === 1) throw options.failFirst();
      turn.onStarted(turn.runner);
      writeFileSync(join(turn.directory, 'work-' + workCalls + '.txt'), 'delivery');
      git(turn.directory, 'add', '.');
      git(turn.directory, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'work ' + workCalls);
      return { session, runner: turn.runner, output: '已完成并提交' };
    },
  };
  const service = new PatrolService({ metrics: fixtureMetrics,
    db, env: {}, issues: () => issues, eligible: () => true, workspace: () => root,
    authorizeOwner: () => undefined, execution, verifyMerge: async () => undefined,
  });
  const settings = Settings.parse({
    enabled: true, dispatch: { agentId: 'dispatcher' },
    executor: options.locked
      ? { agentId: 'worker', model: options.models[0] }
      : { agents: [{ agentId: 'worker', models: [...options.models], permission: 'workspace-write' }] },
    reviewer: null, escalation: null, projects: ['project'],
    repositories: [{ projectId: 'project', address: repo }], syncLinear: false,
  });
  service.save('team', 'owner', settings);
  const waitIdle = async () => {
    const deadline = Date.now() + 30_000;
    while (service.isProcessing(issue.id) && Date.now() < deadline) await delay(20);
    assert.equal(service.isProcessing(issue.id), false, '等待轮巡回合结束超时');
  };
  const close = async () => {
    await service.close();
    closeDatabase(db);
    rmSync(root, { recursive: true, force: true });
  };
  return { root, repo, remote, db, issue, issues, service, workRunners,
    get workCalls() { return workCalls; }, get planCalls() { return planCalls; }, waitIdle, close };
}

test('官方线路余额不足但火山正常：只切到已授权备选并记录线路日志', { timeout: 90_000 }, async () => {
  const f = await fixture({
    models: [officialModel, volcanoModel],
    failFirst: () => new Error('insufficient quota: 免费额度已用尽'),
  });
  try {
    await f.service.tick('team', true);
    await f.waitIdle();
    assert.equal(f.workCalls, 2, '失败后应在用户授权的模型范围内自动重试一次');
    assert.equal(f.workRunners[0]?.model, officialModel);
    assert.equal(f.workRunners[1]?.model, volcanoModel, '官方线路不可用时改用已授权的火山线路');
    const task = f.service.task('team', f.issue.id)!;
    assert.match(task.head ?? '', /^[a-f0-9]{40}$/, '备选线路的交付应被接收');
    assert.notEqual(task.head, git(f.repo, 'rev-parse', 'HEAD'), '交付提交应来自备选线路的新提交');
    assert.ok(['awaiting_review', 'approved', 'done'].includes(task.phase), task.phase);
    assert.ok((task.pastSessions ?? []).some(({ id }) => id === 'attempt-1'), '失败尝试新建的会话应转入历史');
    assert.ok(f.service.logs('team').some(({ action }) => action === '切换授权线路'));
    const health = f.service.lineHealth('team');
    assert.ok(health.some((item) => item.provider === 'deepseek-official' && item.fault === 'quota-exhausted'));
    assert.ok(!health.some((item) => item.provider === 'volcengine-ark'), '成功线路不保留冷却');

    const app = Fastify();
    registerPatrolRoutes(app, {
      service: () => f.service, desktop: () => false, dbPath: () => f.db.path,
      authorize: (_request, teamId) => {
        if (teamId !== 'team') throw appError('FORBIDDEN', '无团队读取权限');
        return 'owner';
      },
    });
    try {
      const response = await app.inject({ url: '/api/automation/patrol/team/health' });
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers['cache-control'], 'no-store');
      const items = response.json<{ items: Array<{ model: string; fault: string }> }>().items;
      assert.ok(items.some((item) => item.fault === 'quota-exhausted'));
      assert.equal((await app.inject({ url: '/api/automation/patrol/other/health' })).statusCode, 403);
    } finally { await app.close(); }
  } finally { await f.close(); }
});

test('锁定模型只报出具体线路并阻塞，不静默切换', { timeout: 90_000 }, async () => {
  const f = await fixture({
    models: [officialModel, volcanoModel],
    locked: true,
    failFirst: () => new Error('insufficient quota: 免费额度已用尽'),
  });
  try {
    await f.service.tick('team', true);
    await f.waitIdle();
    assert.equal(f.workCalls, 1, '锁定模型不得静默改用其他模型');
    assert.equal(f.workRunners[0]?.model, officialModel);
    const task = f.service.task('team', f.issue.id)!;
    assert.equal(task.phase, 'blocked');
    assert.equal(task.recovery?.code, 'quota-exhausted');
    assert.equal(task.runner?.model, officialModel);
    assert.ok(!f.service.logs('team').some(({ action }) => action === '切换授权线路'));

    // 用户补齐额度后提交处理说明：解除该线路冷却并允许重新探测。
    f.service.queueResolution('team', f.issue.id, { text: '已补充官方线路额度', images: [], names: [] });
    const deadline = Date.now() + 30_000;
    while (f.workCalls < 2 && Date.now() < deadline) await delay(20);
    await f.waitIdle();
    assert.equal(f.workCalls, 2, '处理说明应解除冷却并允许重试原锁定模型');
    // Runner 会落库/回读；比较语义字段，避免 undefined 键存在与否被当成“换了模型”。
    assert.equal(f.workRunners[1]?.agentId, f.workRunners[0]?.agentId);
    assert.equal(f.workRunners[1]?.model, f.workRunners[0]?.model);
    assert.equal(f.workRunners[1]?.permission, f.workRunners[0]?.permission);
    assert.equal(f.service.lineHealth('team').length, 0);
    assert.ok(f.service.logs('team').some(({ action }) => action === '线路冷却已解除'));
  } finally { await f.close(); }
});

test('限流线路在服务端等待时间内不重试；有授权备选时切换并保留冷却证据', { timeout: 90_000 }, async () => {
  const f = await fixture({
    models: [officialModel, volcanoModel],
    failFirst: () => Object.assign(new Error('429 Too Many Requests; Retry-After: 90'), { retryAfterMs: 90_000 }),
  });
  try {
    await f.service.tick('team', true);
    await f.waitIdle();
    assert.equal(f.workCalls, 2);
    assert.equal(f.workRunners[1]?.model, volcanoModel);
    const official = f.service.lineHealth('team').find((item) => item.provider === 'deepseek-official');
    assert.equal(official?.fault, 'rate-limited');
    assert.ok(official?.until && Date.parse(official.until) > Date.now(), '应保留服务端等待时间形成的冷却');
    assert.ok(f.service.logs('team').some(({ action, detail }) => action === '线路不可用' && detail.includes('rate-limited')));
  } finally { await f.close(); }
});

test('TAN-11168：全账号额度耗尽、脱敏切换、已知重置时间与防误报口径', () => {
  const now = new Date('2026-12-14T10:00:00.000Z');
  const registry = new LineHealthRegistry({ now: () => now });
  const acct1 = key({ account: 'alice@example.com' });
  const acct2 = key({ account: 'bob-secret-account-98765' });

  // 账号脱敏不得泄露邮箱本地段、密钥或完整账号标识。
  assert.equal(maskAccountRef('alice@example.com'), 'al***@example.com');
  assert.equal(maskAccountRef('bob-secret-account-98765'), 'bob***765');
  assert.doesNotMatch(maskedLineLabel(acct1, 'DSH'), /alice@example\.com/);

  // 余额未知：无故障记录时不误报。
  assert.equal(summarizeQuotaStatus({ candidateLines: [acct1, acct2], health: [], blockedCodes: [] }).allAccountsExhausted, false);

  // 仅部分账号用尽：acct1 耗尽但 acct2 仍健康，不得误报全账号需要充值，且可显示脱敏切换提示。
  const errWithReset = new Error('免费额度已用完，重置时间：2026-12-15T00:00:00Z');
  registry.recordFailure(acct1, errWithReset);
  const partial = summarizeQuotaStatus({
    candidateLines: [acct1, acct2],
    health: registry.list('team'),
    blockedCodes: [],
    switched: { line: maskedLineLabel(acct2, 'DSH'), reason: '原线路额度不足，已切换至已授权备选线路', at: now.toISOString() },
  });
  assert.equal(partial.allAccountsExhausted, false);
  assert.equal(partial.resetAt, undefined);
  assert.ok(partial.switched?.line.includes('bob***765'));
  assert.doesNotMatch(partial.switched?.line ?? '', /bob-secret-account-98765/);

  // 限流、网络、凭据错误、DSH 初始化超时均不得误报全账号需要充值。
  for (const faultError of [
    new Error('429 Too Many Requests; Retry-After: 60'),
    new Error('fetch failed: ECONNRESET'),
    new Error('401 unauthorized: invalid api key'),
    new Error('DSH 初始化超时: ETIMEDOUT'),
  ]) {
    const other = new LineHealthRegistry({ now: () => now });
    other.recordFailure(acct1, faultError);
    assert.equal(
      summarizeQuotaStatus({ candidateLines: [acct1], health: other.list('team'), blockedCodes: [] }).allAccountsExhausted,
      false,
      faultError.message,
    );
  }

  // 全部可用账号均确认额度耗尽：返回 allAccountsExhausted=true 与最早已知重置时间。
  assert.equal(extractQuotaResetAt(errWithReset, now), '2026-12-15T00:00:00.000Z');
  registry.recordFailure(acct2, new Error('insufficient_quota, reset at 2026-12-14T18:00:00Z'));
  const exhausted = summarizeQuotaStatus({
    candidateLines: [acct1, acct2],
    health: registry.list('team'),
    blockedCodes: ['quota-exhausted'],
  });
  assert.equal(exhausted.allAccountsExhausted, true);
  assert.equal(exhausted.resetAt, '2026-12-14T18:00:00.000Z');
  assert.equal(exhausted.switched, undefined);

  // 无明确重置时间时不猜测。
  const noResetReg = new LineHealthRegistry({ now: () => now });
  noResetReg.recordFailure(acct1, new Error('免费额度已耗尽'));
  const noReset = summarizeQuotaStatus({ candidateLines: [acct1], health: noResetReg.list('team'), blockedCodes: ['quota-exhausted'] });
  assert.equal(noReset.allAccountsExhausted, true);
  assert.equal(noReset.resetAt, undefined);

  // 恢复后清除提示。
  registry.recordSuccess(acct1);
  registry.recordSuccess(acct2);
  const recovered = summarizeQuotaStatus({ candidateLines: [acct1, acct2], health: registry.list('team'), blockedCodes: [] });
  assert.equal(recovered.allAccountsExhausted, false);
  assert.equal(recovered.switched, undefined);
});

test('TAN-11168：快照暴露全账号额度耗尽、充值后重试接口、关键路径信号与设备 CPU/内存', { timeout: 90_000 }, async () => {
  const f = await fixture({
    models: [officialModel, volcanoModel],
    locked: true,
    failFirst: () => new Error('insufficient quota: 免费额度已用尽，重置时间 2026-12-15T00:00:00Z'),
  });
  const app = Fastify();
  registerPatrolRoutes(app, {
    service: () => f.service, desktop: () => true, dbPath: () => f.db.path,
    authorize: (_request, teamId) => {
      if (teamId !== 'team') throw appError('FORBIDDEN', '无团队权限');
      return 'owner';
    },
  });
  try {
    // 增加一个被当前事项阻塞的下游事项，验证 signals.downstream 与 /scope 排序。
    const downstream = f.issues.create({ teamId: 'team', title: '下游事项', projectId: 'project', state: 'todo' });
    f.issues.addRelation(f.issue.id, 'blocks', downstream.id);

    await f.service.tick('team', true);
    await f.waitIdle();

    const snapRes = await app.inject({ method: 'GET', url: '/api/automation/patrol/team' });
    assert.equal(snapRes.statusCode, 200);
    const snap = snapRes.json<{
      quota: { allAccountsExhausted: boolean; resetAt?: string; settingsHref: string };
      signals: Record<string, { stage?: string; downstream?: number; reason?: string }>;
      capacity: Array<{ deviceName?: string; deviceLimit?: number | null; cpuPercent?: number; availableGB?: number }>;
    }>();
    assert.equal(snap.quota.allAccountsExhausted, true);
    assert.equal(snap.quota.resetAt, '2026-12-15T00:00:00.000Z');
    assert.equal(snap.quota.settingsHref, '#/settings/providers');
    assert.equal(snap.signals[f.issue.id]?.downstream, 1);
    assert.equal(snap.signals[downstream.id]?.stage, 'dependency');
    assert.match(snap.signals[downstream.id]?.reason ?? '', /前置未完成/);
    assert.equal(snap.capacity[0]?.deviceName, '本机');
    assert.equal(typeof snap.capacity[0]?.cpuPercent, 'number');
    assert.equal(typeof snap.capacity[0]?.availableGB, 'number');
    assert.equal(typeof snap.capacity[0]?.deviceLimit, 'number');

    const scopeRes = await app.inject({ method: 'GET', url: '/api/automation/patrol/team/scope' });
    assert.equal(scopeRes.statusCode, 200);
    const scopeIds = scopeRes.json<{ items: Array<{ issueId: string }> }>().items.map((item) => item.issueId);
    assert.equal(scopeIds[0], f.issue.id, '阻塞/关键上游应排在依赖等待的下游之前');

    // PATCH /state 返回权威 nextAt 且保留原有配置。
    const pauseRes = await app.inject({ method: 'PATCH', url: '/api/automation/patrol/team/state', payload: { enabled: false } });
    assert.equal(pauseRes.statusCode, 200);
    assert.equal(pauseRes.json<{ settings: { enabled: boolean }; nextAt: number | null }>().settings.enabled, false);
    assert.equal(typeof pauseRes.json<{ nextAt: number | null }>().nextAt, 'number');

    // 充值后重试清除额度冷却并恢复阻塞任务。
    const retryRes = await app.inject({ method: 'POST', url: '/api/automation/patrol/team/quota/retry' });
    assert.equal(retryRes.statusCode, 200);
    const retryBody = retryRes.json<{ clearedLines: number; resumedTasks: number }>();
    assert.ok(retryBody.clearedLines >= 1);
    assert.equal(retryBody.resumedTasks, 1);
    const afterRetry = (await app.inject({ method: 'GET', url: '/api/automation/patrol/team' }))
      .json<{ quota: { allAccountsExhausted: boolean }; tasks: Array<{ issueId: string; phase: string }> }>();
    assert.equal(afterRetry.quota.allAccountsExhausted, false);
    assert.notEqual(afterRetry.tasks.find((t) => t.issueId === f.issue.id)?.phase, 'blocked');
  } finally {
    await app.close();
    await f.close();
  }
});
