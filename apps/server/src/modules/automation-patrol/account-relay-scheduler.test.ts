import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AccountRelayScheduler,
  healthyProfileLifecycle,
  profileFailureTransition,
  profileLifecycleAvailability,
  profileLifecycleWakeAt,
  recordProfileSuccess,
  reloginProfileLifecycle,
  startProfileRecoveryProbe,
  type AccountRelayPolicy,
  type AccountRelayProfileInput,
  type AccountRelayAlert,
} from './line-health.ts';
import { planRelayRoute } from '../dispatcher/selector.ts';

function createClock(start: string) {
  let now = new Date(start);
  const timers: Array<{
    id: number;
    callback: () => void;
    delayMs: number;
    at: number;
    cancelled: boolean;
  }> = [];
  let nextId = 1;
  const schedulerOptions = {
    now: () => now,
    scheduleTimer: (callback: () => void, delayMs: number) => {
      const entry = {
        id: nextId++,
        callback,
        delayMs,
        at: now.getTime() + delayMs,
        cancelled: false,
      };
      timers.push(entry);
      return entry.id;
    },
    cancelTimer: (handle: unknown) => {
      const entry = timers.find((item) => item.id === handle);
      if (entry) entry.cancelled = true;
    },
  };
  return {
    get now() {
      return now;
    },
    set(value: Date | string) {
      now = new Date(value);
    },
    advance(ms: number) {
      now = new Date(now.getTime() + ms);
    },
    timers,
    schedulerOptions,
    fireDueTimers() {
      const due = timers
        .filter((entry) => !entry.cancelled && entry.at <= now.getTime())
        .sort((left, right) => left.at - right.at);
      for (const entry of due) entry.callback();
    },
  };
}

function relayProfiles(
  overrides: Partial<AccountRelayProfileInput> = {},
): AccountRelayProfileInput[] {
  return [
    {
      id: 'codex-1',
      provider: 'codex',
      billingType: 'subscription',
      priority: 1,
      deviceId: 'device-1',
      teamId: 'team-1',
      agentId: 'agent-codex',
      label: 'Codex 1',
      ...overrides,
    },
    {
      id: 'codex-2',
      provider: 'codex',
      billingType: 'subscription',
      priority: 5,
      deviceId: 'device-1',
      teamId: 'team-1',
      agentId: 'agent-codex',
      label: 'Codex 2',
    },
    {
      id: 'antigravity-1',
      provider: 'antigravity',
      billingType: 'subscription',
      priority: 20,
      deviceId: 'device-1',
      teamId: 'team-1',
      agentId: 'agent-agy',
      label: 'Antigravity 1',
    },
    {
      id: 'api-key-1',
      provider: 'api_key',
      billingType: 'api_key',
      priority: 99,
      deviceId: 'device-1',
      teamId: 'team-1',
      agentId: 'agent-api',
      label: 'API Key 1',
    },
  ];
}

const crossToolPolicy: AccountRelayPolicy = {
  candidates: ['codex-1', 'codex-2', 'antigravity-1', 'api-key-1'],
  orderingStrategy: 'cross-tool-first',
  allowedErrorCodes: ['quota-exhausted', 'rate-limited'],
  maxRelaysPerTask: 5,
  maxConcurrentPerVendor: 1,
  enabled: true,
  teamId: 'team-1',
};

test('TAN-11215 Profile 状态机：按 resetAt 精准冷却，到期仅一次受控探测，失败回退冷却再可成功', () => {
  const t0 = new Date('2026-12-20T00:00:00.000Z');
  const resetAt = '2026-12-20T01:30:00.000Z';
  const failed = profileFailureTransition({
    profileId: 'codex-1',
    error: new Error(`insufficient_quota：今日额度已用尽，重置时间：${resetAt}`),
    now: t0,
  });
  assert.equal(failed.fault, 'quota-exhausted');
  assert.equal(failed.lifecycle.state, 'cooling');
  assert.equal(failed.lifecycle.resetAt, resetAt);
  assert.equal(failed.lifecycle.cooldownUntil, resetAt);
  assert.equal(failed.alert, null);
  assert.equal(profileLifecycleWakeAt(failed.lifecycle), resetAt);

  const beforeReset = new Date(Date.parse(resetAt) - 1);
  assert.equal(profileLifecycleAvailability(failed.lifecycle, beforeReset).available, false);
  const atReset = new Date(resetAt);
  const dueAvailability = profileLifecycleAvailability(failed.lifecycle, atReset);
  assert.equal(dueAvailability.available, true);
  assert.equal(dueAvailability.probe, true);

  const started = startProfileRecoveryProbe(failed.lifecycle, atReset);
  assert.equal(started.allowed, true);
  assert.equal(started.probe, true);
  assert.equal(started.lifecycle.probePending, true);
  assert.equal(started.lifecycle.probes, 1);
  const secondProbe = startProfileRecoveryProbe(started.lifecycle, atReset);
  assert.equal(secondProbe.allowed, false, '探测结果回执前不允许第二个并发探测');
  assert.match(secondProbe.reason ?? '', /进行中/);
  assert.equal(profileLifecycleAvailability(started.lifecycle, atReset).available, false);

  const failedProbeAt = new Date(atReset.getTime() + 1);
  const failedProbe = profileFailureTransition({
    profileId: 'codex-1',
    previous: started.lifecycle,
    error: new Error('insufficient_quota：免费额度已用尽'),
    now: failedProbeAt,
  });
  assert.equal(failedProbe.lifecycle.state, 'cooling', '探测失败回退冷却，而不是直接恢复 healthy');
  assert.equal(failedProbe.lifecycle.probePending, false);
  assert.equal(failedProbe.lifecycle.probes, 1);
  assert.equal(failedProbe.lifecycle.failures, 2);
  assert.ok(Date.parse(failedProbe.lifecycle.cooldownUntil!) > failedProbeAt.getTime());
  assert.equal(
    profileLifecycleAvailability(failedProbe.lifecycle, new Date(failedProbeAt.getTime() + 1))
      .available,
    false,
  );
  const nextProbeAt = new Date(failedProbe.lifecycle.cooldownUntil!);
  const nextProbe = startProfileRecoveryProbe(failedProbe.lifecycle, nextProbeAt);
  assert.equal(nextProbe.allowed, true);
  assert.equal(nextProbe.probe, true);
  assert.equal(nextProbe.lifecycle.probes, 2);
  const recovered = recordProfileSuccess(nextProbe.lifecycle, nextProbeAt);
  assert.equal(recovered.state, 'healthy');
  assert.equal(profileLifecycleAvailability(recovered, nextProbeAt).available, true);

  // 蒙混/解析不到 resetAt 时不猜测：走本地退避。
  const noReset = profileFailureTransition({
    profileId: 'codex-no-reset',
    error: new Error('免费额度已用尽'),
    now: t0,
  });
  assert.equal(noReset.lifecycle.state, 'cooling');
  assert.equal(noReset.lifecycle.resetAt, null);
  assert.equal(noReset.lifecycle.cooldownUntil, '2026-12-20T00:10:00.000Z');

  // 429 的 Retry-After 精确落入 cooldownUntil，成功后立即清空。
  const rate = profileFailureTransition({
    profileId: 'codex-rate',
    error: Object.assign(new Error('429 Too Many Requests'), { retryAfterMs: 90_000 }),
    now: t0,
  });
  assert.equal(rate.fault, 'rate-limited');
  assert.equal(rate.lifecycle.cooldownUntil, '2026-12-20T00:01:30.000Z');
  assert.equal(rate.lifecycle.resetAt, '2026-12-20T00:01:30.000Z');
  const healthy = healthyProfileLifecycle('codex-1', atReset);
  assert.equal(profileLifecycleAvailability(healthy, atReset).available, true);
  assert.equal(profileLifecycleAvailability(healthy, atReset).probe, false);
});

test('TAN-11215 状态机：403 风控与 401 凭据立即 circuit_open、产出告警，只能人工重置或重登探测恢复', () => {
  const t0 = new Date('2026-12-20T00:00:00.000Z');
  const forbidden = profileFailureTransition({
    profileId: 'codex-1',
    error: new Error('403 Forbidden: risk control triggered'),
    now: t0,
  });
  assert.equal(forbidden.fault, 'permission-denied');
  assert.equal(forbidden.lifecycle.state, 'circuit_open');
  assert.equal(forbidden.lifecycle.circuitReason, 'risk');
  assert.equal(forbidden.alert?.type, 'circuit-open-alert');
  assert.equal(forbidden.alert?.profileId, 'codex-1');
  assert.equal(forbidden.alert?.fault, 'permission-denied');
  assert.equal(
    profileLifecycleAvailability(forbidden.lifecycle, new Date('2027-12-20T00:00:00.000Z'))
      .available,
    false,
  );
  assert.equal(
    startProfileRecoveryProbe(forbidden.lifecycle, t0).allowed,
    false,
    '熔断不会随时间自动放行探测',
  );

  const reloginFailed = reloginProfileLifecycle(
    forbidden.lifecycle,
    { ok: false, error: new Error('403 Forbidden: still blocked') },
    t0,
  );
  assert.equal(reloginFailed.recovered, false);
  assert.equal(reloginFailed.lifecycle.state, 'circuit_open');
  const reloginOk = reloginProfileLifecycle(forbidden.lifecycle, { ok: true }, t0);
  assert.equal(reloginOk.recovered, true);
  assert.equal(reloginOk.lifecycle.state, 'healthy');

  const unauthorized = profileFailureTransition({
    profileId: 'codex-2',
    error: new Error('401 Unauthorized: token expired'),
    now: t0,
  });
  assert.equal(unauthorized.fault, 'credentials-missing');
  assert.equal(unauthorized.lifecycle.state, 'circuit_open');
  assert.equal(unauthorized.lifecycle.circuitReason, 'risk');
  assert.ok(unauthorized.alert);
});

test('TAN-11215 同厂商串行锁：同设备同 provider 只能活跃一个订阅 Profile，api_key 不受该锁限制', () => {
  const clock = createClock('2026-12-20T00:00:00.000Z');
  const scheduler = new AccountRelayScheduler(clock.schedulerOptions);
  scheduler.upsertProfiles([
    ...relayProfiles(),
    {
      id: 'api-key-codex-2',
      provider: 'codex',
      billingType: 'api_key',
      priority: 6,
      deviceId: 'device-1',
      teamId: 'team-1',
      agentId: 'agent-api',
      label: 'Codex API Key 2',
    },
    {
      id: 'api-key-codex-3',
      provider: 'codex',
      billingType: 'api_key',
      priority: 7,
      deviceId: 'device-1',
      teamId: 'team-1',
      agentId: 'agent-api',
      label: 'Codex API Key 3',
    },
    {
      id: 'codex-other-device',
      provider: 'codex',
      billingType: 'subscription',
      priority: 1,
      deviceId: 'device-2',
      teamId: 'team-1',
      agentId: 'agent-codex',
      label: 'Codex 2 号机',
    },
  ]);
  const subscriptionPolicy: AccountRelayPolicy = {
    candidates: ['codex-1', 'codex-2'],
    orderingStrategy: 'custom',
    allowedErrorCodes: ['quota-exhausted'],
    maxRelaysPerTask: 3,
    maxConcurrentPerVendor: 4,
    enabled: true,
  };
  const first = scheduler.select({ sessionKey: 'task-a', policy: subscriptionPolicy });
  assert.equal(first.ok, true);
  assert.equal(first.profileId, 'codex-1');

  const secondPolicy: AccountRelayPolicy = { ...subscriptionPolicy, candidates: ['codex-2'] };
  const second = scheduler.select({ sessionKey: 'task-b', policy: secondPolicy });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'serial-lock');
  assert.equal(
    second.ok === false && second.blockedProfiles.some((entry) => entry.reason === 'serial-lock'),
    true,
  );
  assert.deepEqual(
    scheduler.activeProfileIds('device-1', 'codex').filter((id) => id.startsWith('codex-')),
    ['codex-1'],
    '第二个订阅号无法并发激活',
  );

  // api_key 即使与订阅号同设备、同 provider、同策略并发限制，也不受订阅串行锁影响。
  const apiPolicy: AccountRelayPolicy = {
    candidates: ['api-key-codex-2', 'api-key-codex-3'],
    orderingStrategy: 'custom',
    allowedErrorCodes: ['quota-exhausted'],
    maxRelaysPerTask: 3,
    maxConcurrentPerVendor: 2,
    enabled: true,
  };
  const apiFirst = scheduler.select({ sessionKey: 'task-api-a', policy: apiPolicy });
  const apiSecond = scheduler.select({
    sessionKey: 'task-api-b',
    policy: { ...apiPolicy, candidates: ['api-key-codex-3'] },
  });
  assert.equal(apiFirst.ok, true);
  assert.equal(apiSecond.ok, true);
  assert.equal(apiFirst.profileId, 'api-key-codex-2');
  assert.equal(apiSecond.profileId, 'api-key-codex-3');
  const apiLimit = scheduler.select({
    sessionKey: 'task-api-c',
    policy: { ...apiPolicy, maxConcurrentPerVendor: 1 },
  });
  assert.equal(apiLimit.ok, false, 'api_key 仍遵守策略显式并发上限');
  assert.equal(apiLimit.reason, 'serial-lock');
  assert.equal(
    apiLimit.ok === false &&
      apiLimit.blockedProfiles.some((entry) => entry.reason === 'api-concurrency'),
    true,
  );

  // 不同设备不共享串行锁。
  const otherDevice = scheduler.select({
    sessionKey: 'task-other-device',
    policy: { ...subscriptionPolicy, candidates: ['codex-other-device'] },
  });
  assert.equal(otherDevice.ok, true);

  // 原订阅号失败释放租约后，同设备才能启用第二个订阅号。
  scheduler.recordFailure('codex-1', new Error('insufficient_quota：免费额度已用尽'), {
    sessionKey: 'task-a',
    now: clock.now,
  });
  const afterRelease = scheduler.select({ sessionKey: 'task-b', policy: secondPolicy });
  assert.equal(afterRelease.ok, true);
  assert.equal(afterRelease.profileId, 'codex-2');
});

test('TAN-11215 粘性：同任务/会话复用原 Profile，不因优先级或排序变化无故换号', () => {
  const clock = createClock('2026-12-20T00:00:00.000Z');
  const scheduler = new AccountRelayScheduler(clock.schedulerOptions);
  scheduler.upsertProfiles(relayProfiles());
  const policy: AccountRelayPolicy = {
    candidates: ['codex-1', 'antigravity-1'],
    orderingStrategy: 'cross-tool-first',
    allowedErrorCodes: ['quota-exhausted'],
    maxRelaysPerTask: 3,
    enabled: true,
  };
  const first = scheduler.select({ sessionKey: 'sess-1', policy });
  assert.equal(first.ok, true);
  assert.equal(first.profileId, 'codex-1');
  assert.equal(first.reusedSticky, false);
  assert.equal(first.sticky, true);

  // 新顺序会把 antigravity 排到前面；粘性会话仍保持 codex-1。
  const custom: AccountRelayPolicy = {
    ...policy,
    candidates: ['antigravity-1', 'codex-1'],
    orderingStrategy: 'custom',
  };
  const second = scheduler.select({ sessionKey: 'sess-1', policy: custom });
  assert.equal(second.ok, true);
  assert.equal(second.profileId, 'codex-1');
  assert.equal(second.reusedSticky, true);

  const freshSession = scheduler.select({ sessionKey: 'sess-2', policy: custom });
  assert.equal(freshSession.ok, true);
  assert.equal(freshSession.profileId, 'antigravity-1');
});

test('TAN-11215 403/401 调度护栏：立即熔断并告警，阻断换号碰撞；人工重置/重登探测后恢复', () => {
  const clock = createClock('2026-12-20T00:00:00.000Z');
  const alerts: AccountRelayAlert[] = [];
  const scheduler = new AccountRelayScheduler({
    ...clock.schedulerOptions,
    onAlert: (alert) => alerts.push(alert),
  });
  scheduler.upsertProfiles(relayProfiles());
  const policy: AccountRelayPolicy = {
    ...crossToolPolicy,
    // 即使策略显式放行 risk-blocked / auth-expired，403/401 也必须立即止血，不能自动换号。
    allowedErrorCodes: ['quota-exhausted', 'rate-limited', 'risk-blocked', 'auth-expired'],
  };

  const failed = scheduler.recordFailure(
    'codex-1',
    new Error('403 Forbidden: risk control triggered'),
    {
      sessionKey: 'task-risk',
      policy,
      relayCount: 0,
    },
  );
  assert.equal(failed.fault, 'permission-denied');
  assert.equal(failed.state, 'circuit_open');
  assert.equal(failed.circuitOpen, true);
  assert.equal(failed.circuitReason, 'risk');
  assert.equal(failed.relayAllowed, false);
  assert.equal(failed.requiresManualAction, true);
  assert.equal(failed.alert?.profileId, 'codex-1');
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]?.deviceId, 'device-1');
  assert.equal(scheduler.lifecycle('codex-1')?.state, 'circuit_open');

  const blocked = scheduler.select({
    sessionKey: 'task-risk',
    taskId: 'task-risk',
    deviceId: 'device-1',
    policy,
    errorCode: 'permission-denied',
    relayCount: 1,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'risk-circuit-open');
  assert.equal(blocked.requiresManualAction, true);
  assert.equal(blocked.earliestResetAt, null);
  assert.equal(blocked.wakeAt, null);
  assert.equal(scheduler.activeLeases().length, 0, '没有拿其他账号继续碰撞');
  assert.equal(scheduler.lifecycle('antigravity-1')?.state, 'healthy');
  assert.equal(scheduler.lifecycle('codex-2')?.state, 'healthy');

  // 同设备的新会话也不能绕过风控阻断；不同设备不受影响。
  const sameDevice = scheduler.select({ sessionKey: 'task-other', policy });
  assert.equal(sameDevice.ok, false);
  assert.equal(sameDevice.reason, 'risk-circuit-open');
  const duplicate = scheduler.recordFailure('codex-1', new Error('403 Forbidden: still blocked'), {
    sessionKey: 'task-risk',
    policy,
  });
  assert.equal(duplicate.recorded, false, '重复 403 不重复累加失败与告警');
  assert.equal(alerts.length, 1);

  scheduler.manualReset('codex-1', clock.now);
  assert.equal(scheduler.lifecycle('codex-1')?.state, 'healthy');
  const recovered = scheduler.select({ sessionKey: 'task-risk', deviceId: 'device-1', policy });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.profileId, 'codex-1');
  scheduler.complete('task-risk');

  const credentialFailure = scheduler.recordFailure(
    'codex-1',
    new Error('401 Unauthorized: token expired'),
    { sessionKey: 'task-401', deviceId: 'device-1', policy },
  );
  assert.equal(credentialFailure.fault, 'credentials-missing');
  assert.equal(credentialFailure.state, 'circuit_open');
  assert.equal(credentialFailure.relayAllowed, false);
  assert.equal(credentialFailure.requiresManualAction, true);
  assert.ok(credentialFailure.alert);
  assert.equal(alerts.length, 2);

  const blocked401 = scheduler.select({
    sessionKey: 'task-401',
    deviceId: 'device-1',
    policy,
    errorCode: 'credentials-missing',
  });
  assert.equal(blocked401.ok, false);
  assert.equal(blocked401.reason, 'risk-circuit-open');
  assert.equal(scheduler.activeLeases().length, 0);

  const failedRelogin = scheduler.recordReloginProbe(
    'codex-1',
    new Error('401 Unauthorized: still invalid'),
    clock.now,
  );
  assert.equal(failedRelogin.recovered, false);
  assert.equal(failedRelogin.lifecycle?.state, 'circuit_open');
  const relogin = scheduler.recordReloginProbe('codex-1', undefined, clock.now);
  assert.equal(relogin.recovered, true);
  assert.equal(relogin.lifecycle?.state, 'healthy');
  const afterRelogin = scheduler.select({ sessionKey: 'task-401', deviceId: 'device-1', policy });
  assert.equal(afterRelogin.ok, true);
  assert.equal(afterRelogin.profileId, 'codex-1');
});

test('TAN-11215 默认接力顺序 codex → antigravity → codex 备用号 → API Key，全员耗尽计算 earliestResetAt 并到期唤醒轮巡', () => {
  const clock = createClock('2026-12-20T00:00:00.000Z');
  const scheduler = new AccountRelayScheduler(clock.schedulerOptions);
  scheduler.upsertProfiles(relayProfiles());
  const sessions = { sessionKey: 'task-chain', deviceId: 'device-1', teamId: 'team-1' };
  const policy = crossToolPolicy;
  const resetTimes = {
    'codex-1': '2026-12-20T02:00:00.000Z',
    'antigravity-1': '2026-12-20T01:00:00.000Z',
    'codex-2': '2026-12-20T01:30:00.000Z',
    'api-key-1': '2026-12-20T00:45:00.000Z',
  };

  const initial = scheduler.select({ ...sessions, policy });
  assert.equal(initial.ok, true);
  assert.equal(initial.profileId, 'codex-1');

  const chain: string[] = [initial.profileId];
  let current: string = initial.profileId;
  for (const next of ['antigravity-1', 'codex-2', 'api-key-1']) {
    clock.advance(60_000);
    const failure = scheduler.recordFailure(
      current,
      new Error(
        `insufficient_quota: 免费额度已用尽，reset at ${resetTimes[current as keyof typeof resetTimes]}`,
      ),
      { ...sessions, policy, relayCount: chain.length - 1, now: clock.now },
    );
    assert.equal(failure.fault, 'quota-exhausted');
    assert.equal(failure.state, 'cooling');
    assert.equal(failure.relayAllowed, true);
    const selection = scheduler.select({
      ...sessions,
      policy,
      errorCode: 'quota-exhausted',
      relayCount: chain.length - 1,
      currentProfileId: current,
      currentProvider: scheduler.getProfile(current)?.provider,
      now: clock.now,
    });
    assert.equal(selection.ok, true, `失败账号 ${current} 后应还能接力到 ${next}`);
    assert.equal(selection.profileId, next);
    assert.equal(selection.relayed, true);
    chain.push(selection.profileId);
    current = selection.profileId;
  }
  assert.deepEqual(chain, ['codex-1', 'antigravity-1', 'codex-2', 'api-key-1']);

  clock.advance(60_000);
  const lastFailure = scheduler.recordFailure(
    'api-key-1',
    new Error(`insufficient_quota: 免费额度已用尽，reset at ${resetTimes['api-key-1']}`),
    { ...sessions, policy, relayCount: chain.length - 1, now: clock.now },
  );
  assert.equal(lastFailure.earliestResetAt, resetTimes['api-key-1']);
  const blocked = scheduler.select({
    ...sessions,
    policy,
    errorCode: 'quota-exhausted',
    relayCount: chain.length - 1,
    currentProfileId: 'api-key-1',
    currentProvider: 'api_key',
    now: clock.now,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'all-exhausted');
  assert.equal(blocked.earliestResetAt, resetTimes['api-key-1']);
  assert.equal(blocked.earliestResetAt, '2026-12-20T00:45:00.000Z');
  assert.equal(blocked.wakeAt, blocked.earliestResetAt);
  assert.equal(blocked.requiresManualAction, false);
  assert.equal(blocked.blockedProfiles.length, 4);
  assert.deepEqual(
    new Set(blocked.blockedProfiles.map((entry) => entry.state)),
    new Set(['cooling']),
  );
  assert.equal(scheduler.nextWakeAt(), resetTimes['api-key-1']);

  // 虚拟定时器到点触发轮巡唤醒（不依赖真实 sleep）。
  clock.set(blocked.earliestResetAt!);
  clock.fireDueTimers();
  const wake = scheduler.wakeHistory()[0];
  assert.ok(wake);
  assert.equal(wake.kind, 'account-relay-reset');
  assert.equal(wake.at, resetTimes['api-key-1']);
  assert.equal(wake.earliestResetAt, resetTimes['api-key-1']);
  assert.equal(wake.sessionKey, 'task-chain');
  assert.equal(wake.teamId, 'team-1');
  assert.equal(wake.deviceId, 'device-1');
  assert.deepEqual(new Set(wake.profileIds), new Set(Object.keys(resetTimes)));
  assert.equal(scheduler.pendingWakes().length, 0);

  // 最早的 API Key 到期后只允许一次受控探测；粘性会话回到原号探测。
  const probeSelect = scheduler.select({ ...sessions, policy, now: clock.now });
  assert.equal(probeSelect.ok, true);
  assert.equal(probeSelect.profileId, 'api-key-1');
  assert.equal(probeSelect.probe, true);
  assert.equal(probeSelect.reusedSticky, true, '到期后粘性会话仍回到原号探测');
  assert.equal(scheduler.lifecycle('api-key-1')?.probePending, true);

  const secondSessionProbe = scheduler.select({
    sessionKey: 'task-chain-second',
    deviceId: 'device-1',
    teamId: 'team-1',
    policy,
    now: clock.now,
  });
  assert.equal(secondSessionProbe.ok, false);
  assert.equal(secondSessionProbe.reason, 'all-exhausted');
  assert.equal(secondSessionProbe.earliestResetAt, resetTimes['antigravity-1']);

  // 探测失败回退冷却，不提前放行下一次探测。
  clock.advance(1_000);
  const probeFailed = scheduler.recordFailure(
    'api-key-1',
    new Error('insufficient_quota: 免费额度已用尽'),
    { ...sessions, policy, now: clock.now },
  );
  assert.equal(probeFailed.state, 'cooling');
  assert.equal(probeFailed.lifecycle?.probePending, false);
  assert.equal(probeFailed.lifecycle?.probes, 1);
  assert.equal(probeFailed.lifecycle?.failures, 2);
  assert.ok(Date.parse(probeFailed.lifecycle!.cooldownUntil!) > clock.now.getTime());
});

test('TAN-11215 dispatcher/selector 协同：按策略排序并剔除 dispatcher 判定不可执行的 Agent', () => {
  const now = new Date('2026-12-20T00:00:00.000Z');
  const profiles = relayProfiles().map((profile) => ({
    id: profile.id,
    provider: profile.provider!,
    priority: profile.priority ?? 100,
    enabled: profile.enabled ?? true,
    billingType: profile.billingType ?? 'subscription',
    state: 'healthy' as const,
    cooldownUntil: null,
    agentId: profile.agentId ?? undefined,
    deviceId: profile.deviceId ?? undefined,
  }));
  const plan = planRelayRoute({
    policy: {
      candidates: ['codex-1', 'antigravity-1', 'codex-2', 'api-key-1'],
      orderingStrategy: 'cross-tool-first',
    },
    profiles,
    currentProvider: 'codex',
    excludeProfileId: 'codex-1',
    unavailableAgentIds: new Set(['agent-agy']),
    now,
  });
  assert.deepEqual(
    plan.skippedByExecutor.map((profile) => profile.id),
    ['antigravity-1'],
  );
  assert.deepEqual(
    plan.ordered.map((profile) => profile.id),
    ['codex-2', 'api-key-1'],
  );
});

test('TAN-11215 全员熔断：earliestResetAt 为空且要求人工重置/重登探测，不创建定时唤醒', () => {
  const clock = createClock('2026-12-20T00:00:00.000Z');
  const scheduler = new AccountRelayScheduler(clock.schedulerOptions);
  scheduler.upsertProfiles([
    {
      id: 'probe-exhausted-a',
      provider: 'codex',
      billingType: 'subscription',
      deviceId: 'device-9',
      teamId: 'team-1',
      agentId: 'agent-codex',
      state: 'circuit_open',
      lastFaultCode: 'rate-limited',
    },
    {
      id: 'probe-exhausted-b',
      provider: 'antigravity',
      billingType: 'subscription',
      deviceId: 'device-9',
      teamId: 'team-1',
      agentId: 'agent-agy',
      state: 'circuit_open',
      lastFaultCode: 'quota-exhausted',
    },
  ]);
  const blocked = scheduler.select({
    sessionKey: 'task-manual',
    deviceId: 'device-9',
    policy: {
      candidates: ['probe-exhausted-a', 'probe-exhausted-b'],
      orderingStrategy: 'custom',
      allowedErrorCodes: ['rate-limited', 'quota-exhausted'],
      maxRelaysPerTask: 3,
      enabled: true,
    },
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'all-exhausted');
  assert.equal(blocked.earliestResetAt, null);
  assert.equal(blocked.wakeAt, null);
  assert.equal(blocked.requiresManualAction, true);
  assert.equal(scheduler.pendingWakes().length, 0);
  assert.deepEqual(
    new Set(blocked.blockedProfiles.map((entry) => entry.state)),
    new Set(['circuit_open']),
  );
});
