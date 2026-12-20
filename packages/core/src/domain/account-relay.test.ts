import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AccountProfileSchema,
  CreateAccountProfileSchema,
  CreateRelayPolicySchema,
  RelayPolicySchema,
  ResetAccountProfileSchema,
  UpdateAccountProfileSchema,
  UpdateRelayPolicySchema,
  effectiveMaxConcurrentPerVendor,
  hasSubscriptionSerialLock,
  isProfileSelectable,
  isRelayErrorAllowed,
  mayRelay,
  orderRelayCandidates,
  type RelayCandidateProfile,
} from './account-relay.ts';
import { toJsonSchemas } from '../index.ts';

const TS = '2026-12-20T00:00:00.000Z';

function baseProfile(overrides: Record<string, unknown> = {}) {
  return {
    id: 'profile-1',
    teamId: 'team-1',
    agentId: 'agent-1',
    provider: 'codex',
    label: 'Codex 主号',
    profileDir: 'codex/primary',
    createdAt: TS,
    updatedAt: TS,
    ...overrides,
  };
}

function candidate(
  id: string,
  overrides: Partial<RelayCandidateProfile> = {},
): RelayCandidateProfile {
  return {
    id,
    provider: 'codex',
    priority: 100,
    enabled: true,
    billingType: 'subscription',
    state: 'healthy',
    cooldownUntil: null,
    ...overrides,
  };
}

test('TAN-11213 AccountProfile 契约：默认值、全字段与拒绝非法值', () => {
  const parsed = AccountProfileSchema.parse(baseProfile());
  assert.equal(parsed.sessionShareMode, 'isolated');
  assert.equal(parsed.billingType, 'subscription');
  assert.equal(parsed.priority, 100);
  assert.equal(parsed.enabled, true);
  assert.equal(parsed.state, 'healthy');
  assert.equal(parsed.cooldownUntil, null);
  assert.equal(parsed.lastFaultCode, null);
  assert.equal(parsed.lastErrorSummary, null);

  const full = AccountProfileSchema.parse(
    baseProfile({
      provider: 'antigravity',
      sessionShareMode: 'shared',
      billingType: 'api_key',
      priority: 5,
      enabled: false,
      state: 'circuit_open',
      cooldownUntil: TS,
      lastFaultCode: 'risk-blocked',
      lastErrorSummary: '403 风控，已熔断',
    }),
  );
  assert.equal(full.sessionShareMode, 'shared');
  assert.equal(full.billingType, 'api_key');
  assert.equal(full.state, 'circuit_open');
  assert.equal(full.lastFaultCode, 'risk-blocked');

  for (const provider of ['codex', 'antigravity', 'claude', 'api_key']) {
    assert.equal(AccountProfileSchema.parse(baseProfile({ provider })).provider, provider);
  }
  for (const bad of [
    { provider: 'gemini' },
    { state: 'broken' },
    { sessionShareMode: 'mirror' },
    { billingType: 'free' },
    { priority: -1 },
    { priority: 1.5 },
    { profileDir: '../escape' },
    { profileDir: 'codex/../../escape' },
    { profileDir: 'codex\u0000bad' },
    { profileDir: 'https://evil.example/profile' },
    { profileDir: '' },
    { cooldownUntil: 'not-a-date' },
    { label: '' },
    { id: '' },
  ]) {
    assert.equal(
      AccountProfileSchema.safeParse(baseProfile(bad)).success,
      false,
      `应拒绝非法 Profile：${JSON.stringify(bad)}`,
    );
  }
  // 契约中不存在凭据字段。
  assert.equal('accessToken' in AccountProfileSchema.shape, false);
  assert.equal('refreshToken' in AccountProfileSchema.shape, false);
  assert.equal('apiKey' in AccountProfileSchema.shape, false);
});

test('TAN-11213 创建 Profile 输入：默认值、严格校验、拒绝客户端注入状态/凭据', () => {
  const created = CreateAccountProfileSchema.parse({
    teamId: 'team-1',
    agentId: 'agent-1',
    provider: 'claude',
    label: ' Claude 订阅 ',
    profileDir: 'claude/primary',
  });
  assert.equal(created.label, 'Claude 订阅');
  assert.equal(created.sessionShareMode, 'isolated');
  assert.equal(created.billingType, 'subscription');
  assert.equal(created.priority, 100);
  assert.equal(created.enabled, true);

  assert.equal(
    CreateAccountProfileSchema.safeParse({
      teamId: 'team-1',
      agentId: 'agent-1',
      provider: 'codex',
      label: 'x',
      profileDir: 'codex/x',
      state: 'healthy',
    }).success,
    false,
    '状态由服务端维护，客户端不能直接写入',
  );
  for (const credentialField of ['accessToken', 'refreshToken', 'apiKey', 'token', 'secret']) {
    assert.equal(
      CreateAccountProfileSchema.safeParse({
        teamId: 'team-1',
        agentId: 'agent-1',
        provider: 'codex',
        label: 'x',
        profileDir: 'codex/x',
        [credentialField]: 'sk-should-never-be-accepted',
      }).success,
      false,
      `不应接受凭据字段 ${credentialField}`,
    );
  }
  assert.equal(
    CreateAccountProfileSchema.safeParse({
      teamId: 'team-1',
      agentId: 'agent-1',
      provider: 'codex',
      label: 'x',
      profileDir: 'codex/x',
      priority: 10_001,
    }).success,
    false,
  );

  assert.equal(UpdateAccountProfileSchema.safeParse({}).success, false);
  assert.equal(UpdateAccountProfileSchema.safeParse({ priority: 10 }).success, true);
  assert.equal(UpdateAccountProfileSchema.safeParse({ state: 'healthy' }).success, false);
  assert.equal(UpdateRelayPolicySchema.safeParse({}).success, false);
  assert.equal(UpdateRelayPolicySchema.safeParse({ enabled: false }).success, true);
  assert.equal(ResetAccountProfileSchema.parse({}).reason, undefined);
  assert.equal(ResetAccountProfileSchema.safeParse({ reason: '' }).success, false);
  assert.equal(ResetAccountProfileSchema.safeParse({ force: true }).success, false);
});

test('TAN-11213 RelayPolicy 契约：默认护栏与团队/项目归属校验', () => {
  const teamPolicy = CreateRelayPolicySchema.parse({ teamId: 'team-1' });
  assert.equal(teamPolicy.orderingStrategy, 'cross-tool-first');
  assert.deepEqual(teamPolicy.candidates, []);
  assert.equal(teamPolicy.maxConcurrentPerVendor, 1);
  assert.deepEqual(teamPolicy.allowedErrorCodes, ['quota-exhausted', 'rate-limited']);
  assert.equal(teamPolicy.maxRelaysPerTask, 3);
  assert.equal(teamPolicy.enabled, true);

  assert.equal(CreateRelayPolicySchema.parse({ projectId: 'project-1' }).projectId, 'project-1');
  assert.equal(
    CreateRelayPolicySchema.parse({
      teamId: 'team-1',
      projectId: 'project-1',
      orderingStrategy: 'same-tool-first',
      candidates: ['a', 'b'],
      maxConcurrentPerVendor: 2,
      allowedErrorCodes: ['quota-exhausted', 'auth-expired'],
      maxRelaysPerTask: 5,
      enabled: false,
    }).maxRelaysPerTask,
    5,
  );
  assert.equal(CreateRelayPolicySchema.safeParse({}).success, false, '必须归属团队或项目');
  assert.equal(CreateRelayPolicySchema.safeParse({ teamId: null, projectId: null }).success, false);
  for (const bad of [
    { teamId: 'team-1', orderingStrategy: 'random' },
    { teamId: 'team-1', candidates: ['a', 'a'] },
    { teamId: 'team-1', allowedErrorCodes: ['quota-exhausted', 'quota-exhausted'] },
    { teamId: 'team-1', allowedErrorCodes: ['made-up-code'] },
    { teamId: 'team-1', maxRelaysPerTask: -1 },
    { teamId: 'team-1', maxRelaysPerTask: 21 },
    { teamId: 'team-1', maxConcurrentPerVendor: 0 },
    { teamId: 'team-1', maxConcurrentPerVendor: 17 },
  ]) {
    assert.equal(
      CreateRelayPolicySchema.safeParse(bad).success,
      false,
      `应拒绝非法策略：${JSON.stringify(bad)}`,
    );
  }

  const full = RelayPolicySchema.parse({
    id: 'policy-1',
    teamId: 'team-1',
    projectId: null,
    orderingStrategy: 'custom',
    candidates: ['profile-1'],
    maxConcurrentPerVendor: 3,
    allowedErrorCodes: ['rate-limited'],
    maxRelaysPerTask: 0,
    enabled: true,
    createdAt: TS,
    updatedAt: TS,
  });
  assert.equal(full.orderingStrategy, 'custom');
  assert.equal(full.maxRelaysPerTask, 0);
});

test('TAN-11213 消费级订阅同厂商串行锁：命中候选即强制并发 1', () => {
  const subscription = candidate('sub', { billingType: 'subscription' });
  const apiKey = candidate('api', { billingType: 'api_key', provider: 'api_key' });
  const policy = {
    candidates: ['sub', 'api'],
    maxConcurrentPerVendor: 4,
  };
  assert.equal(hasSubscriptionSerialLock(policy, [subscription, apiKey]), true);
  assert.equal(effectiveMaxConcurrentPerVendor(policy, [subscription, apiKey]), 1);

  const apiOnly = { candidates: ['api'], maxConcurrentPerVendor: 4 };
  assert.equal(hasSubscriptionSerialLock(apiOnly, [subscription, apiKey]), false);
  assert.equal(effectiveMaxConcurrentPerVendor(apiOnly, [subscription, apiKey]), 4);

  // 候选之外的订阅 Profile 不应影响该策略。
  assert.equal(
    effectiveMaxConcurrentPerVendor({ candidates: ['api'], maxConcurrentPerVendor: 2 }, [
      subscription,
      apiKey,
    ]),
    2,
  );
});

test('TAN-11213 护栏：默认仅 quota-exhausted / rate-limited 可触发，且受次数上限约束', () => {
  const policy = {
    enabled: true,
    allowedErrorCodes: ['quota-exhausted', 'rate-limited'] as const,
    maxRelaysPerTask: 3,
  };
  assert.equal(mayRelay(policy, 'quota-exhausted', 0), true);
  assert.equal(mayRelay(policy, 'rate-limited', 2), true);
  assert.equal(mayRelay(policy, 'rate-limited', 3), false, '达到上限不得继续接力');
  assert.equal(mayRelay(policy, 'auth-expired', 0), false, '默认白名单外错误不接力');
  assert.equal(mayRelay(policy, 'risk-blocked', 0), false, '403 风控默认不接力');
  assert.equal(mayRelay({ ...policy, enabled: false }, 'quota-exhausted', 0), false);
  assert.equal(mayRelay({ ...policy, maxRelaysPerTask: 0 }, 'quota-exhausted', 0), false);
  assert.equal(mayRelay(policy, 'quota-exhausted', -1), false, '非法负次数拒绝');
  assert.equal(mayRelay(policy, 'quota-exhausted', 1.5), false);
  assert.equal(
    mayRelay(
      { ...policy, allowedErrorCodes: ['quota-exhausted', 'auth-expired'] },
      'auth-expired',
      0,
    ),
    true,
    '显式配置后允许其他错误码',
  );
  assert.equal(isRelayErrorAllowed(policy, 'timeout'), false);
});

test('TAN-11213 候选选择：停用/熔断不可选，cooling 到期后可恢复选择', () => {
  const now = '2026-12-20T00:00:00.000Z';
  assert.equal(isProfileSelectable(candidate('a'), now), true);
  assert.equal(isProfileSelectable(candidate('a', { enabled: false }), now), false);
  assert.equal(isProfileSelectable(candidate('a', { state: 'circuit_open' }), now), false);
  assert.equal(isProfileSelectable(candidate('a', { state: 'cooling' }), now), false);
  assert.equal(
    isProfileSelectable(
      candidate('a', { state: 'cooling', cooldownUntil: '2026-12-20T00:00:01.000Z' }),
      now,
    ),
    false,
  );
  assert.equal(
    isProfileSelectable(
      candidate('a', { state: 'cooling', cooldownUntil: '2026-12-19T23:59:59.000Z' }),
      now,
    ),
    true,
  );
  assert.equal(
    isProfileSelectable(
      candidate('a', { state: 'cooling', cooldownUntil: '2026-12-20T00:00:00.000Z' }),
      now,
    ),
    true,
    '冷却截止时刻等于当前时刻即可用',
  );
});

test('TAN-11213 候选排序：cross-tool-first / same-tool-first / custom 与 API Key 兜底', () => {
  const profiles: RelayCandidateProfile[] = [
    candidate('codex-main', { provider: 'codex', priority: 1 }),
    candidate('claude-sub', { provider: 'claude', priority: 20 }),
    candidate('antigravity-sub', { provider: 'antigravity', priority: 10 }),
    candidate('openai-key', { provider: 'api_key', billingType: 'api_key', priority: 1 }),
    candidate('claude-key', { provider: 'claude', billingType: 'api_key', priority: 0 }),
    candidate('disabled', { provider: 'claude', enabled: false, priority: 0 }),
    candidate('cooling-future', {
      provider: 'claude',
      state: 'cooling',
      cooldownUntil: '2026-12-21T00:00:00.000Z',
      priority: 0,
    }),
    candidate('circuit', { provider: 'claude', state: 'circuit_open', priority: 0 }),
  ];
  const ids = [
    'codex-main',
    'claude-sub',
    'antigravity-sub',
    'openai-key',
    'claude-key',
    'disabled',
    'cooling-future',
    'circuit',
  ];
  const now = '2026-12-20T00:00:00.000Z';

  const cross = orderRelayCandidates({
    policy: { candidates: ids, orderingStrategy: 'cross-tool-first' },
    profiles,
    currentProvider: 'codex',
    excludeProfileId: 'codex-main',
    now,
  });
  assert.deepEqual(
    cross.map((profile) => profile.id),
    ['antigravity-sub', 'claude-sub', 'claude-key', 'openai-key'],
    '先其他工具（按 priority），再同厂商换号，最后 API Key 兜底；排除当前号与不可用号',
  );

  const same = orderRelayCandidates({
    policy: { candidates: ids, orderingStrategy: 'same-tool-first' },
    profiles,
    currentProvider: 'codex',
    excludeProfileId: 'codex-main',
    now,
  });
  assert.deepEqual(
    same.map((profile) => profile.id),
    ['antigravity-sub', 'claude-sub', 'claude-key', 'openai-key'],
    '无同厂商其他号码时退化为跨工具顺序',
  );

  const sameWithPeer = orderRelayCandidates({
    policy: {
      candidates: [...ids, 'codex-backup', 'codex-key'],
      orderingStrategy: 'same-tool-first',
    },
    profiles: [
      ...profiles,
      candidate('codex-backup', { provider: 'codex', priority: 50 }),
      candidate('codex-key', { provider: 'codex', billingType: 'api_key', priority: 2 }),
    ],
    currentProvider: 'codex',
    excludeProfileId: 'codex-main',
    now,
  });
  assert.deepEqual(
    sameWithPeer.map((profile) => profile.id),
    ['codex-backup', 'antigravity-sub', 'claude-sub', 'claude-key', 'openai-key', 'codex-key'],
    'same-tool-first 先同厂商其他订阅号',
  );

  const custom = orderRelayCandidates({
    policy: { candidates: ['claude-sub', 'codex-main', 'openai-key'], orderingStrategy: 'custom' },
    profiles,
    currentProvider: 'codex',
    now,
  });
  assert.deepEqual(
    custom.map((profile) => profile.id),
    ['claude-sub', 'codex-main', 'openai-key'],
    'custom 严格按候选声明顺序，不做工具分组或 priority 重排',
  );

  // 不修改入参数组
  assert.deepEqual(ids.slice(0, 3), ['codex-main', 'claude-sub', 'antigravity-sub']);
});

test('TAN-11213 JSON Schema 注册表包含账号接力契约', () => {
  const json = toJsonSchemas();
  assert.ok(json.accountProfile);
  assert.ok(json.relayPolicy);
  assert.equal(JSON.stringify(json.accountProfile).includes('accessToken'), false);
});
