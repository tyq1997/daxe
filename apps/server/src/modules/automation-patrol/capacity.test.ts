import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import { openDatabase, closeDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { DeviceService } from '../devices/service.ts';
import { IssueService } from '../issues/service.ts';
import { CapacityWait, PatrolCapacity, type Metrics, type Request } from './capacity.ts';
import { fixtureMetrics } from './capacity-fixture.test-support.ts';
import { Settings } from './contracts.ts';
import type { PatrolExecution } from './execution.ts';
import { registerPatrolRoutes } from './routes.ts';
import { PatrolService } from './service.ts';

const rich: Metrics = (_id, at) => ({ cores: 32, totalMiB: 65536, freeMiB: 49152, busy: 0.15, at });
const base: Request = {
  team: 'a',
  issue: '1',
  agent: 'codex',
  device: 'local',
  account: 'shared',
  automatic: true,
  role: 'execute',
  workload: 'light',
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

test('低内存、资源恢复、探测失败保守启动、远端未知/过期与显式零上限区分', t => {
  const db = openDatabase(':memory:');
  t.after(() => closeDatabase(db));
  migrateDatabase(db);
  let freeMiB = 3072;
  let remoteAt: number | null = null;
  const capacity = new PatrolCapacity(db.sqlite, (device, now) => {
    if (device === 'local') return { cores: 8, totalMiB: 16384, freeMiB, busy: 0.2, at: now };
    if (device === 'remote-big') {
      if (remoteAt === null) return undefined;
      return { cores: 32, totalMiB: 65536, freeMiB: 49152, busy: 0.1, at: remoteAt };
    }
    return undefined;
  });

  // 8 核 16 GB、仅 3 GB 可用：从最多 1 个轻量会话起步，重负载等待。
  const first = capacity.acquire(base, 0);
  const lightView = capacity.view(base, 1);
  assert.equal(lightView.effectiveLimit, 1);
  assert.equal(lightView.fresh, true);
  assert.equal(lightView.freshness, 'fresh');
  assert.throws(() => capacity.acquire({ ...base, issue: '2', team: 'b', agent: 'dsh' }, 1), CapacityWait);
  capacity.release(first, 'local', true);
  assert.equal(capacity.view({ ...base, workload: 'code' }, 1).effectiveLimit, 0);
  assert.equal(capacity.view({ ...base, workload: 'build' }, 1).effectiveLimit, 0);
  assert.equal(capacity.view({ ...base, workload: 'hardware' }, 1).effectiveLimit, 0);

  // 资源紧张跌至 0，随后恢复。
  freeMiB = 256;
  const lowView = capacity.view(base, 1);
  assert.equal(lowView.effectiveLimit, 0);
  assert.equal(lowView.freshness, 'fresh');
  assert.throws(() => capacity.acquire(base, 1), CapacityWait);
  freeMiB = 14336;
  const recovered = capacity.acquire(base, 2);
  assert.ok(recovered);
  capacity.release(recovered, 'local', true);

  // 远端设备未知与过期时 effectiveLimit 为 null（未知），与用户显式设 0 明确区分。
  const remoteReq = { ...base, issue: 'remote-1', device: 'remote-big', workload: 'code' as const };
  const unknownRemote = capacity.view(remoteReq, 100);
  assert.equal(unknownRemote.effectiveLimit, null);
  assert.equal(unknownRemote.sampledAt, null);
  assert.equal(unknownRemote.fresh, false);
  assert.equal(unknownRemote.freshness, 'unknown');
  assert.throws(() => capacity.acquire(remoteReq, 100), /未知/);

  // 显式零上限优先明确为 0（而非未知）。
  const explicitZeroRemote = capacity.view({ ...remoteReq, teamLimit: 0 }, 100);
  assert.equal(explicitZeroRemote.effectiveLimit, 0);
  assert.equal(explicitZeroRemote.reason, '团队硬上限');

  // 远端首次收到高配心跳时，按自身配置独立初始化（3 路），不继承本地或保守值 1。
  remoteAt = 200;
  const freshRemote = capacity.view(remoteReq, 200);
  assert.equal(freshRemote.effectiveLimit, 3);
  assert.equal(freshRemote.fresh, true);
  assert.equal(freshRemote.freshness, 'fresh');

  // 超过 30 秒未更新 -> 远端指标过期，effectiveLimit 为 null 且拒新。
  const staleRemote = capacity.view(remoteReq, 40_000);
  assert.equal(staleRemote.effectiveLimit, null);
  assert.equal(staleRemote.fresh, false);
  assert.equal(staleRemote.freshness, 'stale');
  assert.throws(() => capacity.acquire(remoteReq, 40_000), CapacityWait);

  // 本地探测失败：轻量保守启动 1 路，允许用户设 0 硬上限压低；重负载返回未知并等待。
  const blind = new PatrolCapacity(db.sqlite, () => undefined);
  assert.equal(blind.view(base, 10).effectiveLimit, 1);
  assert.equal(blind.view(base, 10).freshness, 'unknown');
  assert.equal(blind.view({ ...base, teamLimit: 0 }, 10).effectiveLimit, 0);
  assert.equal(blind.view({ ...base, workload: 'code' }, 10).effectiveLimit, null);
  assert.throws(() => blind.acquire({ ...base, workload: 'code' }, 10), CapacityWait);
});

test('跨团队与跨智能体原子占位、限额交集、调度执行分别计数、断电回收与在途会话保护', t => {
  const db = openDatabase(':memory:');
  t.after(() => closeDatabase(db));
  migrateDatabase(db);
  const make = () => new PatrolCapacity(db.sqlite, rich, { accountLimit: 1, globalLimit: 2, leaseMs: 100 });
  const first = make();
  const next = make();
  const token = first.acquire({ ...base, role: 'dispatch' }, 0);
  const other = { ...base, issue: '2', team: 'b', agent: 'dsh' };

  // 同一事项不重复运行；共享账号与全局上限生效。
  assert.throws(() => next.acquire(base, 1), /事项已有/);
  assert.throws(() => next.acquire(other, 1), /共享账号/);
  next.acquire({ ...other, account: 'other', agentLimit: 1 }, 1);
  assert.throws(() => next.acquire({ ...other, issue: '2b', account: 'third', agentLimit: 1 }, 1), /全局|智能体/);
  assert.equal(first.view(base, 2).dispatch, 1);
  assert.equal(first.view(base, 2).execute, 1);

  // 模拟断电后租约过期自动回收；旧进程迟到续租与迟到释放均无效。
  const replacement = next.acquire(base, 101);
  assert.equal(first.renew(token, 102), false);
  first.release(token, 'local', false);
  assert.equal(next.renew(replacement, 103), true);
  assert.throws(() => first.acquire(other, 150), /共享账号/);

  // 原生会话仍在 working 时，重启恢复核对前保留租约不被过期清理。
  db.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('a','团队A','TA')").run();
  db.sqlite.prepare("INSERT INTO projects (id,name,slug,team_id) VALUES ('p1','项目','p1','a')").run();
  const liveIssue = new IssueService(db).create({ teamId: 'a', title: '在途事项', projectId: 'p1', state: 'in_progress' });
  next.release(replacement, 'local', false);
  const protectedToken = next.acquire({ ...base, issue: liveIssue.id }, 110);
  db.sqlite.prepare(`INSERT INTO automation_patrol_tasks (issue_id,team_id,project_id,phase,data)
    VALUES (?,'a','p1','working','{"session":{"id":"sess-live"}}')`).run(liveIssue.id);
  assert.throws(() => next.acquire({ ...base, issue: liveIssue.id }, 500), /事项已有/);
  assert.equal(next.renew(protectedToken, 501), true, '原会话仍在工作，调度器迟到的心跳可续回保留占位');
  assert.equal(first.renew(token, 502), false, '旧占位不能复活');
  db.sqlite.prepare("UPDATE automation_patrol_tasks SET phase='blocked' WHERE issue_id=?").run(liveIssue.id);
  assert.equal(next.renew(protectedToken, 602), false, '离开运行阶段后不可续回过期占位');
  console.log('[TAN-11163] 两团队峰值=2，共享账号峰值=1，过期回收=1，迟到续租被拒绝，在途原生会话租约受保护');
});

test('持续积压逐级扩展，短时峰值不扩容，CPU 滞回、构建变慢与限流降载不杀在途租约', t => {
  const db = openDatabase(':memory:');
  t.after(() => closeDatabase(db));
  migrateDatabase(db);

  // 短时峰值（仅 2 个积压窗口后转空闲）不得触发扩容。
  const spikeCap = new PatrolCapacity(db.sqlite, rich, { windowMs: 100, cooldownMs: 200, healthyWindows: 3 });
  for (let w = 0; w < 6; w++) {
    const now = w * 100;
    const held: string[] = [];
    const burst = w === 2 ? 1 : 6; // 第 2 窗口无积压，打断连续窗口计数
    for (let i = 0; i < burst; i++) {
      try { held.push(spikeCap.acquire({ ...base, issue: `s-${w}-${i}` }, now)); }
      catch (error) { assert.ok(error instanceof CapacityWait); }
    }
    for (const tk of held) spikeCap.release(tk, 'local', true);
  }
  assert.equal(spikeCap.view(base, 600).effectiveLimit, 3, '短时峰值不应扩容');

  // 持续积压逐步扩展超过 5 路；用户更低硬上限始终压制有效上限；限流降载受冷却保护且不杀在途任务。
  let busy = 0.15;
  const cap = new PatrolCapacity(db.sqlite, (_id, at) => ({ cores: 32, totalMiB: 65536, freeMiB: 49152, busy, at }),
    { windowMs: 100, cooldownMs: 200, healthyWindows: 3 });
  const tokens: string[] = [];
  let seq = 0;
  for (let window = 0; window < 20; window++) {
    const now = window * 100;
    for (const token of tokens.splice(0)) cap.release(token, 'local', true);
    for (let i = 0; i < 9; i++) {
      try { tokens.push(cap.acquire({ ...base, issue: String(++seq) }, now)); }
      catch (error) { assert.ok(error instanceof CapacityWait); }
    }
    if (window < 3) assert.equal(tokens.length, 3);
  }
  assert.ok(tokens.length > 5, '高配持续积压应逐步超过 5 路');
  assert.equal(cap.view({ ...base, teamLimit: 2 }, 2001).effectiveLimit, 2, '允许用户设置更低硬上限');

  // 限流降载：折半上限并进入冷却，冷却期内二次压力不继续折半；已运行租约继续续租不被终止。
  cap.pressure('local', 2100, '线路限流');
  const afterPressure = cap.view(base, 2101);
  assert.ok(afterPressure.effectiveLimit !== null && afterPressure.effectiveLimit < afterPressure.used);
  assert.equal(afterPressure.reason, '线路限流');
  const limitAfterFirst = afterPressure.effectiveLimit;
  cap.pressure('local', 2150, '线路限流');
  assert.equal(cap.view(base, 2151).effectiveLimit, limitAfterFirst, '冷却期内不重复折半');
  assert.ok(tokens.every(token => cap.renew(token, 2152)), '降载只限制新增，不终止在途租约');
  for (const token of tokens.splice(0)) cap.release(token, 'local', true, 1000, 2200);

  // 构建变慢（> 1.4x）在冷却后触发降载。
  const buildA = cap.acquire({ ...base, issue: 'b-1', workload: 'build' }, 2500);
  cap.release(buildA, 'local', true, 1000, 2510);
  const buildB = cap.acquire({ ...base, issue: 'b-2', workload: 'build' }, 2600);
  cap.release(buildB, 'local', true, 1600, 2610);
  assert.equal(cap.view(base, 2620).reason, '构建变慢');

  // CPU 滞回：0.80（介于 0.75 与 0.90 之间）既不直接拒新，也不触发扩容；0.95 触发 CPU 繁忙拒新。
  busy = 0.95;
  assert.throws(() => cap.acquire({ ...base, issue: 'cpu-hot' }, 3000), /CPU 繁忙/);
  busy = 0.8;
  const warmToken = cap.acquire({ ...base, issue: 'cpu-warm' }, 3300);
  assert.ok(warmToken);
  cap.release(warmToken, 'local', true);
});

test('相同积压与资源轨迹下的固定和自动并发对照', t => {
  // 120 个轻量任务同时入队，每件用时 1 秒，内存按预算模型计量。
  const simulate = (automatic: boolean) => {
    const db = openDatabase(':memory:');
    t.after(() => closeDatabase(db));
    migrateDatabase(db);
    const cap = new PatrolCapacity(db.sqlite, rich, { windowMs: 1000, cooldownMs: 1000, healthyWindows: 2 });
    const waits: number[] = [];
    let peak = 0;
    let seconds = 0;
    while (waits.length < 120 && seconds < 120) {
      const tokens: string[] = [];
      while (waits.length < 120) {
        try {
          tokens.push(cap.acquire({ ...base, issue: String(waits.length), automatic, teamLimit: automatic ? 12 : 3 }, seconds * 1000));
        } catch (error) {
          assert.ok(error instanceof CapacityWait);
          break;
        }
        waits.push(seconds);
      }
      peak = Math.max(peak, tokens.length);
      seconds++;
      for (const token of tokens) cap.release(token, 'local', true);
    }
    assert.equal(waits.length, 120);
    return { perMinute: 7200 / seconds, p95Seconds: waits[Math.ceil(waits.length * 0.95) - 1]!, peakMiB: peak * 768 };
  };
  const fixed = simulate(false);
  const auto = simulate(true);
  console.log('[TAN-11163] 模拟固定 / 自动', JSON.stringify({ fixed, auto }));
  assert.ok(auto.perMinute > fixed.perMinute && auto.p95Seconds < fixed.p95Seconds);
});

test('PatrolService 集成：锁定智能体满载排队不改派、重复事件不重跑、异常退出回收名额并暴露负载视图', async t => {
  const root = mkdtempSync(join(tmpdir(), 'daxe-patrol-cap-'));
  const dbDir = join(root, 'data');
  mkdirSync(dbDir);
  const repo = join(root, 'source');
  const remote = join(root, 'remote.git');
  git(root, 'init', '--bare', remote);
  git(root, 'init', '--initial-branch=dev', repo);
  writeFileSync(join(repo, 'README.md'), 'baseline\n');
  git(repo, 'add', 'README.md');
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=t@example.test', 'commit', '-m', 'init');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', 'origin', 'dev');

  const db = openDatabase(join(dbDir, 'test.db'));
  migrateDatabase(db);
  db.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team','并发团队','CP')").run();
  db.sqlite.prepare("INSERT INTO projects (id,name,slug,team_id) VALUES ('project','项目','project','team')").run();
  // locked 上限 1；spare 空闲且上限 4，验证锁定满载时绝不私自改派给 spare。
  db.sqlite.prepare("INSERT INTO agents (id,name,adapter_type,team_id,enabled,max_concurrent_runs,unlimited_concurrency) VALUES ('locked','锁定智能体','external','team',1,1,0)").run();
  db.sqlite.prepare("INSERT INTO agents (id,name,adapter_type,team_id,enabled,max_concurrent_runs,unlimited_concurrency) VALUES ('spare','备选智能体','external','team',1,4,0)").run();

  const issues = new IssueService(db);
  const first = issues.create({ teamId: 'team', title: '事项一', projectId: 'project', state: 'todo' });
  const second = issues.create({ teamId: 'team', title: '事项二', projectId: 'project', state: 'todo' });

  let failFirst!: (error: Error) => void;
  let firstStarted!: () => void;
  const firstRunning = new Promise<void>(resolve => { firstStarted = resolve; });
  const startedAgents: Array<{ issueId: string; agentId: string }> = [];
  const execution: PatrolExecution = {
    agent: (id: string) => ['locked', 'spare'].includes(id)
      ? { id, name: id === 'locked' ? '锁定智能体' : '备选智能体', adapterType: 'external', adapterConfig: '{}',
        command: null, args: '[]', cwd: null, deviceId: null, teamId: 'team', env: '{}', enabled: 1, modelRef: null }
      : undefined,
    models: async () => ({ models: [{ id: 'm1', label: 'M1', efforts: [{ id: 'low', label: 'Low' }] }] }),
    list: async () => [],
    archive: async () => undefined,
    sessionBusy: async () => false,
    turn: async (input: Parameters<PatrolExecution['turn']>[0]) => {
      startedAgents.push({ issueId: input.issue.id, agentId: input.runner.agentId });
      // 模拟原生客户端迟迟未返回 onSession / onStarted。
      if (input.issue.id === first.id) {
        firstStarted();
        await new Promise<void>((_resolve, reject) => { failFirst = reject; });
      }
      const session = { agentId: input.runner.agentId, id: 's-' + input.issue.id, directory: input.directory };
      input.onSession?.(session, input.runner);
      input.onStarted?.(input.runner);
      writeFileSync(join(input.directory, `${input.issue.id}.txt`), 'ok\n');
      git(input.directory, 'add', '.');
      git(input.directory, '-c', 'user.name=Test', '-c', 'user.email=t@example.test', 'commit', '-m', input.issue.identifier);
      return { session, runner: input.runner, output: '已完成并提交' };
    },
  } as unknown as PatrolExecution;

  const service = new PatrolService({
    metrics: fixtureMetrics,
    db,
    env: {},
    issues: () => issues,
    eligible: () => true,
    authorizeOwner: () => undefined,
    workspace: () => root,
    execution,
    verifyMerge: async () => undefined,
  });
  const app = Fastify();
  registerPatrolRoutes(app, {
    service: () => service,
    authorize: () => 'owner',
    desktop: () => true,
    dbPath: () => join(dbDir, 'test.db'),
  });
  t.after(async () => {
    await service.close();
    await app.close();
    closeDatabase(db);
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const makeSettings = (issueIds: string[], routes: Array<{ issueId: string; agentId: string; address: string }>) =>
    Settings.parse({
      enabled: true,
      capacity: { automatic: true },
      dispatch: { agentId: 'locked' },
      executor: {
        agentIds: ['locked', 'spare'],
        agents: [
          { agentId: 'locked', model: 'm1', effort: 'low', permission: 'workspace-write' },
          { agentId: 'spare', model: 'm1', effort: 'low', permission: 'workspace-write' },
        ],
      },
      reviewer: null,
      projects: ['project'],
      issueIds,
      repositories: [{ projectId: 'project', address: repo }],
      issueRoutes: routes,
      syncLinear: false,
    });

  // 先让事项一稳定占满 locked 的唯一名额，再加入同样锁定到 locked 的事项二。
  service.save('team', 'owner', makeSettings([first.id], [{ issueId: first.id, agentId: 'locked', address: repo }]));
  await service.tick('team', true);
  await firstRunning;
  assert.equal(issues.get(first.id).state, 'in_progress');
  assert.equal(issues.get(first.id).assigneeId, 'locked');

  service.save('team', 'owner', makeSettings(
    [first.id, second.id],
    [
      { issueId: first.id, agentId: 'locked', address: repo },
      { issueId: second.id, agentId: 'locked', address: repo },
    ],
  ));
  await service.tick('team', true);

  // 等待事项二落盘排队理由，并验证重复扫描不会重跑事项一，也不会把事项二改派给 spare。
  const deadline = Date.now() + 10_000;
  while (!service.task('team', second.id)?.capacityWait && Date.now() < deadline) await delay(25);
  assert.match(service.task('team', second.id)?.capacityWait ?? '', /智能体上限/);
  await service.tick('team', true);
  await delay(50);
  assert.deepEqual(startedAgents, [{ issueId: first.id, agentId: 'locked' }], '锁定满载时不得改派给备选智能体，也不重复运行');

  // 路由快照暴露设备、模式、已用/有效上限、调整时间、限制原因、新鲜度及等待信号。
  const res = await app.inject({ method: 'GET', url: '/api/automation/patrol/team' });
  assert.equal(res.statusCode, 200);
  const snap = res.json();
  const lockedRow = snap.capacity.find((row: { agentId: string }) => row.agentId === 'locked');
  assert.ok(lockedRow);
  assert.equal(lockedRow.device, 'local');
  assert.equal(lockedRow.automatic, true);
  assert.equal(lockedRow.used, 1);
  assert.equal(lockedRow.effectiveLimit, 1);
  assert.equal(lockedRow.fresh, true);
  assert.equal(lockedRow.freshness, 'fresh');
  assert.equal(lockedRow.execute, 1);
  assert.equal(snap.signals[second.id]?.stage, 'capacity');
  assert.equal(issues.get(second.id).state, 'todo');
  const patched = await app.inject({ method: 'PATCH', url: '/api/automation/patrol/team/capacity',
    payload: { teamLimit: 99, devices: { local: 10 } } });
  assert.equal(patched.statusCode, 200);
  assert.deepEqual(patched.json().settings.capacity, { automatic: false, teamLimit: 99, devices: { local: 10 } });
  assert.equal(service.config('team')?.settings.capacity?.automatic, false);

  // 事项一异常退出后自动回收名额，下一轮事项二仍在 locked 上执行完成。
  failFirst(new Error('模拟执行器异常退出'));
  const recoverDeadline = Date.now() + 20_000;
  while (service.isProcessing(first.id) && Date.now() < recoverDeadline) await delay(25);
  await service.tick('team', true);
  while (service.task('team', second.id)?.phase !== 'done' && Date.now() < recoverDeadline) await delay(25);
    assert.equal(service.task('team', second.id)?.phase, 'done');
  assert.deepEqual(startedAgents, [
    { issueId: first.id, agentId: 'locked' },
    { issueId: second.id, agentId: 'locked' },
  ]);
});

test('远端设备心跳写入 device_leases、切换设备与重启按主机独立计算，重连或过期不复用旧采样', t => {
  const db = openDatabase(':memory:');
  t.after(() => closeDatabase(db));
  migrateDatabase(db);
  let now = Date.UTC(2026, 11, 14, 10, 0, 0);
  const devices = new DeviceService(db, { now: () => now, leaseTtlMs: 5_000 });
  const pair = (name: string, key: string) => {
    const { code } = devices.createPairingCode({ ownerId: 'owner-1', teamId: null });
    return devices.pair({ code, name, publicKey: key }).device.id;
  };
  const smallId = pair('低配远端', 'remote-small-public-key-0123456789abcdef');
  const bigId = pair('高配远端', 'remote-big-public-key-fedcba9876543210');

  devices.connect(smallId, 'cn-s1');
  devices.connect(bigId, 'cn-b1');
  devices.heartbeat(smallId, {
    connectionId: 'cn-s1',
    resources: { cores: 8, totalMiB: 16384, freeMiB: 3072, busy: 0.2 },
  });
  devices.heartbeat(bigId, {
    connectionId: 'cn-b1',
    resources: { cores: 32, totalMiB: 65536, freeMiB: 49152, busy: 0.1 },
  });

  // 使用默认 SQLite 指标读取器，验证两台远端主机各自独立计算。
  const capacity = new PatrolCapacity(db.sqlite);
  assert.equal(capacity.view({ ...base, device: smallId, workload: 'light' }, now).effectiveLimit, 1);
  assert.equal(capacity.view({ ...base, device: smallId, workload: 'code' }, now).effectiveLimit, 0);
  assert.equal(capacity.view({ ...base, device: bigId, workload: 'code' }, now).effectiveLimit, 3);

  // 高配远端重连但尚未发新心跳：旧连接采样不得复用，必须返回未知。
  devices.connect(bigId, 'cn-b2');
  const afterReconnect = capacity.view({ ...base, device: bigId, workload: 'code' }, now);
  assert.equal(afterReconnect.effectiveLimit, null);
  assert.equal(afterReconnect.freshness, 'unknown');

  // 新连接上报自身配置后立即恢复；重启新实例后仍按当前主机独立计算。
  now += 500;
  devices.heartbeat(bigId, {
    connectionId: 'cn-b2',
    resources: { cores: 32, totalMiB: 65536, freeMiB: 49152, busy: 0.1 },
  });
  const restarted = new PatrolCapacity(db.sqlite);
  assert.equal(restarted.view({ ...base, device: bigId, workload: 'code' }, now).effectiveLimit, 3);
  assert.equal(restarted.view({ ...base, device: smallId, workload: 'light' }, now).effectiveLimit, 1);

  // 超过租约 TTL 未续期：远端指标不可信，有效上限返回未知并拒绝新增。
  const expiredAt = now + 6_000;
  assert.equal(restarted.view({ ...base, device: bigId, workload: 'code' }, expiredAt).effectiveLimit, null);
  assert.throws(() => restarted.acquire({ ...base, device: bigId, workload: 'code' }, expiredAt), CapacityWait);
});

test('多团队抢占共享全局上限、保留每事项独立目录并同仓库串行合并', async t => {
  const root = mkdtempSync(join(tmpdir(), 'daxe-patrol-cap-multi-'));
  const dbDir = join(root, 'data');
  mkdirSync(dbDir);
  const repo = join(root, 'source');
  const remote = join(root, 'remote.git');
  git(root, 'init', '--bare', remote);
  git(root, 'init', '--initial-branch=dev', repo);
  writeFileSync(join(repo, 'README.md'), 'baseline\n');
  git(repo, 'add', 'README.md');
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=t@example.test', 'commit', '-m', 'init');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', 'origin', 'dev');

  const db = openDatabase(join(dbDir, 'test.db'));
  migrateDatabase(db);
  db.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team-a','团队A','TA'),('team-b','团队B','TB')").run();
  db.sqlite.prepare("INSERT INTO projects (id,name,slug,team_id) VALUES ('proj-a','项目A','pa','team-a'),('proj-b','项目B','pb','team-b')").run();
  db.sqlite.prepare("INSERT INTO agents (id,name,adapter_type,team_id,enabled,max_concurrent_runs,unlimited_concurrency) VALUES ('agent-a','智能体A','external','team-a',1,4,0),('agent-b','智能体B','external','team-b',1,4,0)").run();

  const issues = new IssueService(db);
  const issueA = issues.create({ teamId: 'team-a', title: '团队A事项', projectId: 'proj-a', state: 'todo' });
  const issueB = issues.create({ teamId: 'team-b', title: '团队B事项', projectId: 'proj-b', state: 'todo' });

  let running = 0;
  let peak = 0;
  let releaseA!: () => void;
  let aStarted!: () => void;
  const aGate = new Promise<void>(resolve => { releaseA = resolve; });
  const aRunning = new Promise<void>(resolve => { aStarted = resolve; });
  const directories = new Map<string, string>();
  const execution: PatrolExecution = {
    agent: (id: string) => (id === 'agent-a' || id === 'agent-b')
      ? { id, name: id, adapterType: 'external', adapterConfig: '{}', command: null, args: '[]', cwd: null,
        deviceId: null, teamId: id === 'agent-a' ? 'team-a' : 'team-b', env: '{}', enabled: 1, modelRef: null }
      : undefined,
    models: async () => ({ models: [{ id: 'm1', label: 'M1', efforts: [{ id: 'low', label: 'Low' }] }] }),
    list: async () => [],
    archive: async () => undefined,
    sessionBusy: async () => false,
    turn: async (input: Parameters<PatrolExecution['turn']>[0]) => {
      running += 1;
      peak = Math.max(peak, running);
      directories.set(input.issue.id, input.directory);
      const session = { agentId: input.runner.agentId, id: 's-' + input.issue.id, directory: input.directory };
      input.onSession?.(session, input.runner);
      input.onStarted?.(input.runner);
      try {
        if (input.issue.id === issueA.id) {
          aStarted();
          await aGate;
        }
        writeFileSync(join(input.directory, `${input.issue.id}.txt`), input.issue.identifier + '\n');
        git(input.directory, 'add', '.');
        git(input.directory, '-c', 'user.name=Test', '-c', 'user.email=t@example.test', 'commit', '-m', input.issue.identifier);
        return { session, runner: input.runner, output: '已完成并提交' };
      } finally {
        running -= 1;
      }
    },
  } as unknown as PatrolExecution;

  const service = new PatrolService({
    metrics: fixtureMetrics,
    db,
    env: { DAXE_PATROL_GLOBAL_LIMIT: '1' },
    issues: () => issues,
    eligible: () => true,
    authorizeOwner: () => undefined,
    workspace: () => root,
    execution,
    verifyMerge: async () => undefined,
  });
  t.after(async () => {
    await service.close();
    closeDatabase(db);
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const cfg = (projectId: string, issueId: string, agentId: string) => Settings.parse({
    enabled: true,
    capacity: { automatic: true },
    dispatch: { agentId },
    executor: { agentIds: [agentId], agents: [{ agentId, model: 'm1', effort: 'low', permission: 'workspace-write' }] },
    reviewer: null,
    projects: [projectId],
    issueIds: [issueId],
    repositories: [{ projectId, address: repo }],
    issueRoutes: [{ issueId, agentId, address: repo }],
    syncLinear: false,
  });

  service.save('team-a', 'owner', cfg('proj-a', issueA.id, 'agent-a'));
  service.save('team-b', 'owner', cfg('proj-b', issueB.id, 'agent-b'));
  service.start();

  await service.tick('team-a', true);
  await aRunning;
  await service.tick('team-b', true);

  const waitDeadline = Date.now() + 10_000;
  while (!service.task('team-b', issueB.id)?.capacityWait && Date.now() < waitDeadline) await delay(25);
  assert.match(service.task('team-b', issueB.id)?.capacityWait ?? '', /全局上限/);
  assert.equal(peak, 1, '多团队抢占不得突破全局并发上限');

  // 放行团队 A，团队 B 收到名额释放唤醒并串行合并到同一 origin/dev。
  releaseA();
  // verify 并行执行时同仓库合并会排队；25s 在繁忙机器上只够跑到 approved，给足收尾时间。
  const doneDeadline = Date.now() + 120_000;
  while ((service.task('team-a', issueA.id)?.phase !== 'done' || service.task('team-b', issueB.id)?.phase !== 'done') &&
    Date.now() < doneDeadline) {
    await delay(40);
  }
  assert.equal(service.task('team-a', issueA.id)?.phase, 'done');
  assert.equal(service.task('team-b', issueB.id)?.phase, 'done');
  assert.equal(peak, 1, '全流程并行数不得超过全局上限 1');
  assert.notEqual(directories.get(issueA.id), directories.get(issueB.id), '每事项保留独立隔离目录');
  const devHead = git(remote, 'rev-parse', 'refs/heads/dev');
  const files = git(remote, 'ls-tree', '--name-only', devHead).split(/\r?\n/);
  assert.ok(files.includes(`${issueA.id}.txt`) && files.includes(`${issueB.id}.txt`), '同仓库串行合并应完整保留两项交付');
});

test('手动档位忽略资源折算：8 核 4GiB 可用时仍按人工上限放行', () => {
  const db = openDatabase(':memory:');
  migrateDatabase(db);
  // 资源紧张：8 核、可用内存仅 4 GiB，busy 很低但物理余量只够 1~2 路。
  const tight: Metrics = (_device, at) => ({ cores: 8, totalMiB: 16384, freeMiB: 4096, busy: 0.1, at });
  const request = (issue: string): Request => ({
    team: 'team', issue, agent: 'a', account: 'a', device: 'local',
    role: 'execute', workload: 'code', automatic: false, teamLimit: 999,
  });

  const manual = new PatrolCapacity(db.sqlite, tight);
  const ten = (id: number) => ({ ...request('same-' + id), teamLimit: 99, deviceLimit: 10 });
  const slots = Array.from({ length: 10 }, (_, id) => manual.acquire(ten(id), 500));
  assert.equal(manual.view(ten(10), 500).effectiveLimit, 10);
  assert.throws(() => manual.acquire(ten(10), 500), /手动上限/);
  for (const slot of slots) manual.release(slot, 'local', true, undefined, 501);
  const first = manual.acquire(request('i1'), 1000);
  const second = manual.acquire(request('i2'), 1000);
  const third = manual.acquire(request('i3'), 1000);
  const view = manual.view(request('i4'), 1000);
  assert.ok(first && second && third, '忽略资源折算时人工上限内应连续放行');
  assert.equal(view.effectiveLimit, 999, '有效上限等于人工设置的团队上限');
  // 人工上限（teamLimit=999）就是最终约束，硬上限里它最小，reason 归为「团队硬上限」。
  assert.equal(view.reason, '团队硬上限');
  manual.release(first, 'local', true, undefined, 1001);
  manual.release(second, 'local', true, undefined, 1001);
  manual.release(third, 'local', true, undefined, 1001);
  closeDatabase(db);
});

test('手动档位下的远端外部智能体无硬件采样时，仍按人工上限放行而不是上限未知', () => {
  const db = openDatabase(':memory:');
  migrateDatabase(db);
  const noMetrics: Metrics = () => undefined;
  const capacity = new PatrolCapacity(db.sqlite, noMetrics);
  const req = (issue: string): Request => ({
    team: 'team', issue, agent: 'remote-dsh', account: 'remote-dsh', device: 'unknown-remote',
    role: 'execute', workload: 'code', automatic: false, teamLimit: 15, deviceLimit: 14,
  });
  const before = capacity.view(req('i1'), 1000);
  assert.equal(before.effectiveLimit, 14);
  assert.equal(before.deviceLimit, 14);
  const token = capacity.acquire(req('i1'), 1000);
  assert.ok(token);
  const after = capacity.view(req('i2'), 1001);
  assert.equal(after.used, 1);
  assert.equal(after.effectiveLimit, 14);
  capacity.release(token, 'unknown-remote', true, undefined, 1002);
  closeDatabase(db);
});
