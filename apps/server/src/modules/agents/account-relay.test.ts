import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { z } from 'zod';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AccountProfileService, RelayPolicyService } from './account-relay.ts';
import { AccountRelayError } from './account-relay-errors.ts';

interface Fixture {
  handle: DbHandle;
  base: string;
  root: string;
  profiles: AccountProfileService;
  policies: RelayPolicyService;
}

function setup(t: TestContext): Fixture {
  const base = mkdtempSync(join(tmpdir(), 'daex-account-relay-svc-'));
  const root = join(base, 'profiles');
  mkdirSync(root, { recursive: true });
  const handle = openDatabase(join(base, 'daex.db'));
  migrateDatabase(handle);
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 11, 20, 0, 0, 0) + tick++ * 1000).toISOString();
  handle.sqlite
    .prepare('INSERT INTO teams (id, name, key) VALUES (?, ?, ?)')
    .run('team-1', 'Team One', 'T1');
  handle.sqlite
    .prepare('INSERT INTO agents (id, name, team_id, adapter_type) VALUES (?, ?, ?, ?)')
    .run('agent-1', 'Codex One', 'team-1', 'codex');
  handle.sqlite
    .prepare('INSERT INTO agents (id, name, team_id, adapter_type) VALUES (?, ?, ?, ?)')
    .run('agent-2', 'Claude One', 'team-1', 'claude');
  const profiles = new AccountProfileService(handle, { profilesRoot: root, now });
  const policies = new RelayPolicyService(handle, { now });
  t.after(() => {
    closeDatabase(handle);
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { handle, base, root, profiles, policies };
}

function addSecondTeam(fixture: Fixture): void {
  fixture.handle.sqlite
    .prepare('INSERT INTO teams (id, name, key) VALUES (?, ?, ?)')
    .run('team-2', 'Team Two', 'T2');
  fixture.handle.sqlite
    .prepare('INSERT INTO agents (id, name, team_id, adapter_type) VALUES (?, ?, ?, ?)')
    .run('agent-3', 'Other Agent', 'team-2', 'codex');
}

function expectRelay(fn: () => unknown, code: string, status?: number): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof AccountRelayError, `应抛 AccountRelayError，实际：${String(error)}`);
    assert.equal(error.code, code);
    if (status !== undefined) assert.equal(error.status, status);
    return true;
  });
}

function expectZod(fn: () => unknown): void {
  assert.throws(fn, (error: unknown) => error instanceof z.ZodError);
}

test('TAN-11213 Profile CRUD：创建/查询/过滤/更新/启停/重置冷却与熔断/删除', (t) => {
  const c = setup(t);
  assert.deepEqual(c.profiles.list(), []);

  const primary = c.profiles.create({
    teamId: 'team-1',
    agentId: 'agent-1',
    provider: 'codex',
    label: '  Codex 主号  ',
    profileDir: 'codex/primary',
  });
  assert.match(primary.id, /^[0-9a-f-]{36}$/);
  assert.equal(primary.label, 'Codex 主号');
  assert.equal(primary.teamId, 'team-1');
  assert.equal(primary.agentId, 'agent-1');
  assert.equal(primary.sessionShareMode, 'isolated');
  assert.equal(primary.billingType, 'subscription');
  assert.equal(primary.priority, 100);
  assert.equal(primary.enabled, true);
  assert.equal(primary.state, 'healthy');
  assert.equal(primary.cooldownUntil, null);
  assert.equal(primary.lastFaultCode, null);
  assert.equal(primary.lastErrorSummary, null);

  const backup = c.profiles.create({
    teamId: 'team-1',
    agentId: 'agent-2',
    provider: 'claude',
    label: 'Claude 备号',
    profileDir: 'claude/backup',
    billingType: 'api_key',
    sessionShareMode: 'shared',
    priority: 5,
    enabled: false,
  });
  // 按 priority 升序。
  assert.deepEqual(
    c.profiles.list({ teamId: 'team-1' }).map((item) => item.id),
    [backup.id, primary.id],
  );
  assert.deepEqual(
    c.profiles.list({ agentId: 'agent-2' }).map((item) => item.id),
    [backup.id],
  );
  assert.deepEqual(
    c.profiles.list({ provider: 'codex' }).map((item) => item.id),
    [primary.id],
  );
  assert.deepEqual(
    c.profiles.list({ billingType: 'api_key' }).map((item) => item.id),
    [backup.id],
  );
  assert.deepEqual(
    c.profiles.list({ sessionShareMode: 'shared' }).map((item) => item.id),
    [backup.id],
  );
  assert.deepEqual(
    c.profiles.list({ enabled: false }).map((item) => item.id),
    [backup.id],
  );
  assert.deepEqual(c.profiles.list({ teamId: 'team-2' }), []);
  assert.deepEqual(c.profiles.get(primary.id), primary);
  expectRelay(() => c.profiles.get('missing'), 'NOT_FOUND', 404);

  const updated = c.profiles.update(primary.id, {
    label: 'Codex 主力',
    priority: 1,
    profileDir: 'codex/primary-renamed',
    sessionShareMode: 'shared',
    billingType: 'api_key',
  });
  assert.equal(updated.label, 'Codex 主力');
  assert.equal(updated.priority, 1);
  assert.equal(updated.profileDir, 'codex/primary-renamed');
  assert.equal(updated.sessionShareMode, 'shared');
  assert.equal(updated.billingType, 'api_key');
  assert.equal(updated.createdAt, primary.createdAt);
  assert.ok(updated.updatedAt > primary.updatedAt, 'updatedAt 应刷新');
  assert.deepEqual(
    c.profiles.list({ teamId: 'team-1' }).map((item) => item.id),
    [primary.id, backup.id],
  );

  expectZod(() => c.profiles.update(primary.id, {}));
  expectZod(() => c.profiles.update(primary.id, { state: 'healthy' }));
  expectZod(() => c.profiles.update(primary.id, { priority: -1 }));
  expectZod(() => c.profiles.update(primary.id, { accessToken: 'nope' }));
  expectRelay(() => c.profiles.update('missing', { priority: 1 }), 'NOT_FOUND', 404);

  assert.equal(c.profiles.setEnabled(primary.id, { enabled: false }).enabled, false);
  assert.equal(c.profiles.setEnabled(primary.id, { enabled: true }).enabled, true);
  expectZod(() => c.profiles.setEnabled(primary.id, { enabled: 'yes' }));
  expectZod(() => c.profiles.setEnabled(primary.id, {}));

  // 冷却 / 熔断状态只能由系统写入；手动重置必须恢复 healthy 并清空故障信息。
  c.handle.sqlite
    .prepare(
      `UPDATE agent_account_profiles
          SET state = 'circuit_open', cooldown_until = ?, last_fault_code = ?, last_error_summary = ?
        WHERE id = ?`,
    )
    .run('2026-12-20T01:00:00.000Z', 'risk-blocked', 'HTTP 403 风控熔断', primary.id);
  const circuit = c.profiles.get(primary.id);
  assert.equal(circuit.state, 'circuit_open');
  assert.equal(circuit.lastFaultCode, 'risk-blocked');
  const resetPrimary = c.profiles.resetState(primary.id, { reason: '人工确认恢复' });
  assert.equal(resetPrimary.state, 'healthy');
  assert.equal(resetPrimary.cooldownUntil, null);
  assert.equal(resetPrimary.lastFaultCode, null);
  assert.equal(resetPrimary.lastErrorSummary, null);
  const rawReset = c.handle.sqlite
    .prepare(
      'SELECT state, cooldown_until, last_fault_code, last_error_summary FROM agent_account_profiles WHERE id = ?',
    )
    .get(primary.id) as {
    state: string;
    cooldown_until: string | null;
    last_fault_code: string | null;
    last_error_summary: string | null;
  };
  assert.deepEqual(rawReset, {
    state: 'healthy',
    cooldown_until: null,
    last_fault_code: null,
    last_error_summary: null,
  });

  c.handle.sqlite
    .prepare("UPDATE agent_account_profiles SET state = 'cooling', cooldown_until = ? WHERE id = ?")
    .run('2026-12-20T02:00:00.000Z', backup.id);
  assert.equal(c.profiles.resetState(backup.id).state, 'healthy');
  assert.equal(c.profiles.resetState(backup.id, {}).cooldownUntil, null);
  expectZod(() => c.profiles.resetState(primary.id, { reason: '' }));
  expectZod(() => c.profiles.resetState(primary.id, { extra: true }));
  expectRelay(() => c.profiles.resetState('missing'), 'NOT_FOUND', 404);

  c.profiles.remove(backup.id);
  assert.deepEqual(
    c.profiles.list().map((item) => item.id),
    [primary.id],
  );
  expectRelay(() => c.profiles.get(backup.id), 'NOT_FOUND', 404);
  expectRelay(() => c.profiles.remove(backup.id), 'NOT_FOUND', 404);
});

test('TAN-11213 Profile 安全：Zod 全量校验、凭据字段拒绝、路径越界/软链逃逸/目录重叠/团队不匹配', (t) => {
  const c = setup(t);
  const outside = join(c.base, 'outside');

  expectZod(() =>
    c.profiles.create({
      teamId: 'team-1',
      agentId: 'agent-1',
      provider: 'codex',
      label: 'x',
      profileDir: 'codex/x',
      accessToken: 'should-be-rejected',
    }),
  );
  expectZod(() =>
    c.profiles.create({
      teamId: 'team-1',
      agentId: 'agent-1',
      provider: 'unknown-cli',
      label: 'x',
      profileDir: 'codex/x',
    }),
  );
  expectZod(() =>
    c.profiles.create({
      teamId: 'team-1',
      agentId: 'agent-1',
      provider: 'codex',
      label: '',
      profileDir: 'codex/x',
    }),
  );
  expectZod(() =>
    c.profiles.create({
      teamId: 'team-1',
      agentId: 'agent-1',
      provider: 'codex',
      label: 'x',
      profileDir: '../escape',
    }),
  );

  expectRelay(
    () =>
      c.profiles.create({
        teamId: 'team-1',
        agentId: 'agent-1',
        provider: 'codex',
        label: '越界',
        profileDir: outside,
      }),
    'PATH_ESCAPE',
  );

  const good = c.profiles.create({
    teamId: 'team-1',
    agentId: 'agent-1',
    provider: 'codex',
    label: 'Codex A',
    profileDir: 'codex/a',
  });
  // 同一目录 / 父子目录都不允许（目录必须互相隔离）。
  expectRelay(
    () =>
      c.profiles.create({
        teamId: 'team-1',
        agentId: 'agent-2',
        provider: 'codex',
        label: '重复目录',
        profileDir: 'codex/a',
      }),
    'CONFLICT',
    409,
  );
  expectRelay(
    () =>
      c.profiles.create({
        teamId: 'team-1',
        agentId: 'agent-2',
        provider: 'codex',
        label: '嵌套目录',
        profileDir: 'codex/a/nested',
      }),
    'CONFLICT',
    409,
  );

  // root 内的绝对路径是允许的（仍会做真实路径边界校验）。
  const absoluteInside = join(c.root, 'api', 'key-inside');
  const absolute = c.profiles.create({
    teamId: 'team-1',
    agentId: 'agent-2',
    provider: 'api_key',
    label: '绝对路径',
    profileDir: absoluteInside,
    billingType: 'api_key',
  });
  assert.equal(absolute.profileDir, absoluteInside);

  // 更新到与已有 Profile 重叠的目录也要拦截。
  expectRelay(
    () => c.profiles.update(absolute.id, { profileDir: 'codex/a/child' }),
    'CONFLICT',
    409,
  );
  assert.equal(c.profiles.update(absolute.id, { priority: 20 }).priority, 20);

  // 智能体不存在 / 不属于该团队。
  expectRelay(
    () =>
      c.profiles.create({
        teamId: 'team-1',
        agentId: 'ghost-agent',
        provider: 'codex',
        label: 'x',
        profileDir: 'codex/ghost',
      }),
    'AGENT_NOT_FOUND',
    404,
  );
  addSecondTeam(c);
  expectRelay(
    () =>
      c.profiles.create({
        teamId: 'team-2',
        agentId: 'agent-1',
        provider: 'codex',
        label: 'x',
        profileDir: 'codex/cross-team',
      }),
    'VALIDATION_ERROR',
  );

  // 软链逃逸：先合法创建（目录尚不存在），随后把该目录替换为指向 root 之外的 Junction/软链。
  const escapeProfile = c.profiles.create({
    teamId: 'team-1',
    agentId: 'agent-1',
    provider: 'codex',
    label: '逃逸样本',
    profileDir: 'codex/linked-escape',
  });
  const escapePath = join(c.root, 'codex', 'linked-escape');
  mkdirSync(escapePath, { recursive: true });
  rmSync(escapePath, { recursive: true, force: true });
  mkdirSync(outside, { recursive: true });
  symlinkSync(outside, escapePath, process.platform === 'win32' ? 'junction' : 'dir');

  const inspection = c.profiles.validateDirectory(escapeProfile.id);
  assert.equal(inspection.ok, false);
  assert.equal(inspection.code, 'PATH_ESCAPE');
  expectRelay(() => c.profiles.initDirectory(escapeProfile.id), 'PATH_ESCAPE');
  expectRelay(
    () =>
      c.profiles.create({
        teamId: 'team-1',
        agentId: 'agent-1',
        provider: 'codex',
        label: '穿透链接',
        profileDir: 'codex/linked-escape/child',
      }),
    'PATH_ESCAPE',
  );
  // 没有通过软链在 root 外创建任何东西。
  assert.equal(existsSync(join(outside, 'child')), false);
  void good;
});

test('TAN-11213 响应与 DB 回读零凭据明文：自由文本字段输出经 redactSecrets 脱敏', (t) => {
  const c = setup(t);
  const profile = c.profiles.create({
    teamId: 'team-1',
    agentId: 'agent-1',
    provider: 'codex',
    label: 'Codex 主号',
    profileDir: 'codex/primary',
  });
  c.handle.sqlite
    .prepare(
      `UPDATE agent_account_profiles
          SET label = ?, last_fault_code = ?, last_error_summary = ?
        WHERE id = ?`,
    )
    .run(
      '账号 token=labelsecret123',
      'provider-auth: token=faultsecret123',
      '失败 Authorization: Bearer abcdefghijklmnop；api_key=summarysecret123；sk-1234567890abcdef',
      profile.id,
    );

  const view = c.profiles.get(profile.id);
  const dump = JSON.stringify({ view, list: c.profiles.list({ teamId: 'team-1' }) });
  for (const secret of [
    'labelsecret123',
    'faultsecret123',
    'summarysecret123',
    'abcdefghijklmnop',
    'sk-1234567890abcdef',
  ]) {
    assert.equal(dump.includes(secret), false, `响应泄露了明文凭据片段：${secret}`);
  }
  assert.ok(view.label.includes('***'));
  assert.ok(view.lastFaultCode?.includes('***'));
  assert.ok(view.lastErrorSummary?.includes('***'));
  for (const key of ['accessToken', 'refreshToken', 'apiKey', 'token', 'secret', 'credential']) {
    assert.equal(key in view, false, `响应不应出现字段 ${key}`);
  }
  // 即便目录名本身长得像凭据：输出被脱敏，但内部目录操作仍必须基于原始路径。
  const odd = c.profiles.create({
    teamId: 'team-1',
    agentId: 'agent-1',
    provider: 'codex',
    label: '路径含敏感样式片段',
    profileDir: 'codex/token=routepathsecret123',
  });
  assert.ok(odd.profileDir.includes('***'));
  assert.equal(odd.profileDir.includes('routepathsecret123'), false);
  const oddInit = c.profiles.initDirectory(odd.id);
  assert.equal(
    existsSync(join(c.root, 'codex', 'token=routepathsecret123', 'sessions')),
    true,
    '初始化必须使用真实目录，而不是脱敏后的展示路径',
  );
  assert.equal(JSON.stringify(oddInit).includes('routepathsecret123'), false);
  // 错误摘要在 DB 中也不应被业务层二次写回明文。
  assert.equal(c.profiles.resetState(profile.id).lastErrorSummary, null);
});

test('TAN-11213 RelayPolicy CRUD：默认护栏、订阅同厂商串行锁、候选与启停校验', (t) => {
  const c = setup(t);
  const subCodex = c.profiles.create({
    teamId: 'team-1',
    agentId: 'agent-1',
    provider: 'codex',
    label: 'Codex 订阅',
    profileDir: 'codex/sub-1',
  });
  const apiKey = c.profiles.create({
    teamId: 'team-1',
    agentId: 'agent-1',
    provider: 'api_key',
    label: '按量 Key',
    profileDir: 'api/key-1',
    billingType: 'api_key',
  });
  c.profiles.create({
    teamId: 'team-1',
    agentId: 'agent-2',
    provider: 'claude',
    label: 'Claude 订阅',
    profileDir: 'claude/sub-2',
  });

  const defaults = c.policies.create({ teamId: 'team-1' });
  assert.equal(defaults.orderingStrategy, 'cross-tool-first');
  assert.deepEqual(defaults.candidates, []);
  assert.equal(defaults.maxConcurrentPerVendor, 1);
  assert.deepEqual(defaults.allowedErrorCodes, ['quota-exhausted', 'rate-limited']);
  assert.equal(defaults.maxRelaysPerTask, 3);
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.subscriptionSerialLocked, false);
  assert.equal(defaults.projectId, null);

  const policy = c.policies.create({
    teamId: 'team-1',
    orderingStrategy: 'same-tool-first',
    candidates: [subCodex.id, apiKey.id],
    maxConcurrentPerVendor: 4,
    allowedErrorCodes: ['quota-exhausted'],
    maxRelaysPerTask: 2,
  });
  assert.equal(policy.orderingStrategy, 'same-tool-first');
  assert.deepEqual(policy.candidates, [subCodex.id, apiKey.id]);
  assert.equal(policy.maxConcurrentPerVendor, 1, '含消费级订阅候选时强制并发 1');
  assert.equal(policy.subscriptionSerialLocked, true);
  assert.deepEqual(policy.allowedErrorCodes, ['quota-exhausted']);
  assert.equal(policy.maxRelaysPerTask, 2);
  const rawPolicy = c.handle.sqlite
    .prepare(
      'SELECT max_concurrent_per_vendor AS max, candidates_json AS candidates FROM relay_policies WHERE id = ?',
    )
    .get(policy.id) as { max: number; candidates: string };
  assert.equal(rawPolicy.max, 1, '落库值也必须被钳制为 1');
  assert.deepEqual(JSON.parse(rawPolicy.candidates), [subCodex.id, apiKey.id]);

  const apiOnly = c.policies.create({
    teamId: 'team-1',
    candidates: [apiKey.id],
    maxConcurrentPerVendor: 4,
    orderingStrategy: 'custom',
  });
  assert.equal(apiOnly.maxConcurrentPerVendor, 4, '纯 API Key 策略可配置并发');
  assert.equal(apiOnly.subscriptionSerialLocked, false);
  assert.equal(apiOnly.orderingStrategy, 'custom');

  // 纯 API Key：显式改并发生效；加入订阅候选后立即回到 1。
  const raised = c.policies.update(policy.id, {
    candidates: [apiKey.id],
    maxConcurrentPerVendor: 3,
  });
  assert.equal(raised.maxConcurrentPerVendor, 3);
  assert.equal(raised.subscriptionSerialLocked, false);
  const lockedAgain = c.policies.update(policy.id, { candidates: [subCodex.id, apiKey.id] });
  assert.equal(lockedAgain.maxConcurrentPerVendor, 1);
  assert.equal(lockedAgain.subscriptionSerialLocked, true);
  expectZod(() => c.policies.update(policy.id, {}));
  expectZod(() => c.policies.update(policy.id, { orderingStrategy: 'random' }));
  expectZod(() => c.policies.update(policy.id, { allowedErrorCodes: ['made-up'] }));
  expectZod(() => c.policies.update(policy.id, { candidates: [subCodex.id, subCodex.id] }));
  expectRelay(
    () => c.policies.update(policy.id, { candidates: ['missing-profile'] }),
    'CANDIDATE_NOT_FOUND',
    404,
  );
  expectRelay(() => c.policies.update('missing', { enabled: false }), 'NOT_FOUND', 404);

  // 跨团队候选拦截。
  addSecondTeam(c);
  const otherTeamProfile = c.profiles.create({
    teamId: 'team-2',
    agentId: 'agent-3',
    provider: 'codex',
    label: '别队账号',
    profileDir: 'other/account',
  });
  expectRelay(
    () => c.policies.update(policy.id, { candidates: [otherTeamProfile.id] }),
    'CANDIDATE_TEAM_MISMATCH',
  );
  expectRelay(
    () => c.policies.create({ teamId: 'team-1', candidates: [otherTeamProfile.id] }),
    'CANDIDATE_TEAM_MISMATCH',
  );

  const otherPolicy = c.policies.create({ teamId: 'team-2' });
  assert.deepEqual(
    c.policies
      .list({ teamId: 'team-1' })
      .map((item) => item.id)
      .sort(),
    [defaults.id, policy.id, apiOnly.id].sort(),
  );
  assert.deepEqual(
    c.policies.list({ teamId: 'team-2' }).map((item) => item.id),
    [otherPolicy.id],
  );

  assert.equal(c.policies.setEnabled(apiOnly.id, { enabled: false }).enabled, false);
  assert.deepEqual(
    c.policies.list({ enabled: false }).map((item) => item.id),
    [apiOnly.id],
  );
  assert.equal(c.policies.setEnabled(apiOnly.id, { enabled: true }).enabled, true);
  expectZod(() => c.policies.setEnabled(apiOnly.id, { enabled: 'no' }));
  expectZod(() => c.policies.create({}));
  expectZod(() => c.policies.create({ teamId: 'team-1', maxRelaysPerTask: 21 }));
  expectZod(() => c.policies.create({ teamId: 'team-1', candidates: ['a', 'a'] }));

  c.policies.remove(defaults.id);
  expectRelay(() => c.policies.get(defaults.id), 'NOT_FOUND', 404);
  expectRelay(() => c.policies.remove(defaults.id), 'NOT_FOUND', 404);
});

test('TAN-11213 护栏联动：Profile 改为订阅即钳制策略并发；删除 Profile 清理候选引用', (t) => {
  const c = setup(t);
  const api = c.profiles.create({
    teamId: 'team-1',
    agentId: 'agent-1',
    provider: 'api_key',
    label: '按量 Key',
    profileDir: 'api/key-linkage',
    billingType: 'api_key',
  });
  const extra = c.profiles.create({
    teamId: 'team-1',
    agentId: 'agent-1',
    provider: 'api_key',
    label: '备用 Key',
    profileDir: 'api/key-extra',
    billingType: 'api_key',
  });
  const policy = c.policies.create({
    teamId: 'team-1',
    candidates: [api.id],
    maxConcurrentPerVendor: 5,
  });
  assert.equal(policy.maxConcurrentPerVendor, 5);
  assert.equal(policy.subscriptionSerialLocked, false);

  // 把按量 Key 改成订阅 Profile → 引用它的策略立刻被钳制为 1。
  c.profiles.update(api.id, { billingType: 'subscription' });
  const clamped = c.policies.get(policy.id);
  assert.equal(clamped.maxConcurrentPerVendor, 1);
  assert.equal(clamped.subscriptionSerialLocked, true);

  // 改回 api_key 不会自动恢复（需用户显式调高）。
  c.profiles.update(api.id, { billingType: 'api_key' });
  assert.equal(c.policies.get(policy.id).maxConcurrentPerVendor, 1);
  const raised = c.policies.update(policy.id, {
    candidates: [api.id, extra.id],
    maxConcurrentPerVendor: 4,
  });
  assert.equal(raised.maxConcurrentPerVendor, 4);
  assert.equal(raised.subscriptionSerialLocked, false);

  // 删除被引用的 Profile → 从候选列表中清理，不留下悬空 id。
  c.profiles.remove(api.id);
  const cleaned = c.policies.get(policy.id);
  assert.deepEqual(cleaned.candidates, [extra.id]);
  assert.equal(cleaned.maxConcurrentPerVendor, 4);
  assert.equal(cleaned.subscriptionSerialLocked, false);
  // 可以把剩余候选再更新为合法值，不会因悬空引用失败。
  assert.deepEqual(c.policies.update(policy.id, { candidates: [extra.id] }).candidates, [extra.id]);
});

test('TAN-11213 项目级接力策略：自动归属项目团队，按团队/项目过滤；目录校验与初始化', (t) => {
  const c = setup(t);
  c.handle.sqlite
    .prepare('INSERT INTO projects (id, name, slug, team_id) VALUES (?, ?, ?, ?)')
    .run('project-1', 'Relay Project', 'relay-project', 'team-1');
  const profile = c.profiles.create({
    teamId: 'team-1',
    agentId: 'agent-1',
    provider: 'codex',
    label: 'Codex Worker',
    profileDir: 'codex/worker-1',
    sessionShareMode: 'shared',
  });

  const policy = c.policies.create({ projectId: 'project-1', candidates: [profile.id] });
  assert.equal(policy.teamId, 'team-1', '项目级策略应继承项目团队以便鉴权');
  assert.equal(policy.projectId, 'project-1');
  assert.deepEqual(
    c.policies.list({ teamId: 'team-1' }).map((item) => item.id),
    [policy.id],
  );
  assert.deepEqual(
    c.policies.list({ projectId: 'project-1' }).map((item) => item.id),
    [policy.id],
  );
  assert.deepEqual(c.policies.list({ teamId: 'team-2' }), []);

  // 目录只读校验：创建 Profile 时不落盘；初始化后才存在。
  assert.equal(existsSync(join(c.root, 'codex', 'worker-1')), false);
  const before = c.profiles.validateDirectory(profile.id);
  assert.equal(before.ok, true);
  assert.equal(before.resolved, join(c.root, 'codex', 'worker-1'));
  expectRelay(() => c.profiles.initDirectory('missing'), 'NOT_FOUND', 404);

  const initialized = c.profiles.initDirectory(profile.id);
  assert.equal(initialized.provider, 'codex');
  assert.equal(initialized.profileDir, join(c.root, 'codex', 'worker-1'));
  assert.equal(initialized.codexHome, initialized.profileDir);
  assert.equal(initialized.env['CODEX_HOME'], initialized.profileDir);
  assert.equal(initialized.sessions?.mode, 'shared');
  assert.ok(initialized.sessions?.path);
  assert.equal(existsSync(initialized.sessions?.path ?? ''), true);
  const expectedStrategy = process.platform === 'win32' ? 'junction' : 'symlink';
  assert.equal(initialized.sessions?.strategy, expectedStrategy);
  assert.equal(c.profiles.validateDirectory(profile.id).ok, true);
  // 幂等：再次初始化复用已有链接。
  assert.equal(c.profiles.initDirectory(profile.id).sessions?.strategy, 'existing');
});
