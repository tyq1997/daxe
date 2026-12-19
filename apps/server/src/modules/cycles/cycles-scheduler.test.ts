import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { CycleService } from './service.ts';

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function setup(
  t: TestContext,
  options: { now?: () => Date; tickMs?: number; effectiveAt?: string; newYork?: boolean } = {},
): { handle: DbHandle; service: CycleService } {
  const dir = mkdtempSync(join(tmpdir(), 'daex-cycle-sched-'));
  const handle = openDatabase(join(dir, 'daex.db'));
  migrateDatabase(handle);
  t.after(() => {
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows 句柄 */
    }
  });
  const zone1 = options.newYork ? 'America/New_York' : 'UTC';
  handle.sqlite
    .prepare(
      `INSERT INTO teams (id,name,key,timezone,cycle_length_days)
       VALUES ('team-1','One','ONE','${zone1}',14),('team-2','Two','TWO','UTC',7)`,
    )
    .run();
  return {
    handle,
    service: new CycleService(handle, {
      now: options.now ?? (() => new Date('2026-01-15T00:00:01.000Z')),
      tickMs: options.tickMs,
      effectiveAt: options.effectiveAt,
    }),
  };
}

function addIssue(handle: DbHandle, id: string, teamId: string, state = 'todo'): void {
  handle.sqlite
    .prepare(
      `INSERT INTO issues (id,identifier,title,state,priority,creator_type,creator_id,team_id,version)
       VALUES (?,?, 'T',?,'medium','user','u1',?,1)`,
    )
    .run(id, id.toUpperCase(), state, teamId);
}

function cycleIdOf(handle: DbHandle, teamId: string, number: number): string | undefined {
  return (
    handle.sqlite.prepare('SELECT id FROM cycles WHERE team_id = ? AND number = ?').get(teamId, number) as
      | { id: string }
      | undefined
  )?.id;
}

function cycleIdForIssue(handle: DbHandle, issueId: string): string | null {
  return (handle.sqlite.prepare('SELECT cycle_id FROM issues WHERE id = ?').get(issueId) as { cycle_id: string | null })
    .cycle_id;
}

test('真实定时器自动结转：到期后无需 HTTP 即创建下一周期并迁移事项', async (t) => {
  let current = new Date('2026-01-14T23:59:59.000Z');
  const { handle, service } = setup(t, { now: () => current, tickMs: 15 });
  addIssue(handle, 'todo-1', 'team-1');
  const cycle = service.create({
    teamId: 'team-1',
    startsAt: '2026-01-01T00:00:00.000Z',
    endsAt: '2026-01-15T00:00:00.000Z',
  });
  service.setIssue(cycle.id, { issueId: 'todo-1', cycleId: cycle.id });

  assert.equal(service.schedulerStatus.running, false);
  assert.equal(service.schedulerStatus.paused, false);
  assert.equal(service.get(cycle.id).status, 'active');
  service.startLoop();
  service.startLoop(); // 幂等
  assert.equal(service.schedulerStatus.running, true);

  current = new Date('2026-01-15T00:00:01.000Z');
  await delay(100);

  const nextId = cycleIdOf(handle, 'team-1', 2);
  assert.ok(nextId, '定时器应自动创建下一周期');
  assert.equal(cycleIdForIssue(handle, 'todo-1'), nextId, '未完成事项自动结转到下一周期');
  assert.equal(
    (handle.sqlite.prepare('SELECT status FROM cycles WHERE id = ?').get(cycle.id) as { status: string }).status,
    'completed',
    '到期周期自动标记为完成',
  );
  service.stopLoop();
  assert.equal(service.schedulerStatus.running, false);
});

test('暂停与恢复：暂停时自动结转不处理，恢复后继续', (t) => {
  const { handle, service } = setup(t, { now: () => new Date('2026-01-15T00:00:01.000Z') });
  addIssue(handle, 'todo-1', 'team-1');
  const cycle = service.create({
    teamId: 'team-1',
    startsAt: '2026-01-01T00:00:00.000Z',
    endsAt: '2026-01-15T00:00:00.000Z',
  });
  service.setIssue(cycle.id, { issueId: 'todo-1', cycleId: cycle.id });

  service.setPaused(true);
  assert.equal(service.isPaused(), true);
  assert.equal(service.schedulerStatus.paused, true);
  assert.equal(service.scheduledTick().processed, 0, '暂停时不处理');
  assert.equal(cycleIdOf(handle, 'team-1', 2), undefined);

  service.setPaused(false);
  assert.equal(service.scheduledTick().processed, 1, '恢复后处理到期周期');
  assert.ok(cycleIdOf(handle, 'team-1', 2));
});

test('生效时间：早于生效时刻不结转，到达后自动生效', (t) => {
  let current = new Date('2026-01-15T00:00:01.000Z');
  const { handle, service } = setup(t, {
    now: () => current,
    effectiveAt: '2026-01-16T00:00:00.000Z',
  });
  addIssue(handle, 'todo-1', 'team-1');
  const cycle = service.create({
    teamId: 'team-1',
    startsAt: '2026-01-01T00:00:00.000Z',
    endsAt: '2026-01-15T00:00:00.000Z',
  });
  service.setIssue(cycle.id, { issueId: 'todo-1', cycleId: cycle.id });

  assert.equal(service.schedulerStatus.effectiveAt, '2026-01-16T00:00:00.000Z');
  assert.equal(service.scheduledTick().processed, 0, '未到生效时间不结转');
  current = new Date('2026-01-16T00:00:01.000Z');
  const result = service.scheduledTick();
  assert.equal(result.processed, 1, '到生效时间后结转');
  assert.equal(result.moved, 1);
});

test('重复触发幂等：多轮调度只结转一次，不重复建周期或迁移', (t) => {
  const { handle, service } = setup(t, { now: () => new Date('2026-01-15T00:00:01.000Z') });
  addIssue(handle, 'todo-1', 'team-1');
  addIssue(handle, 'done-1', 'team-1', 'done');
  const cycle = service.create({
    teamId: 'team-1',
    startsAt: '2026-01-01T00:00:00.000Z',
    endsAt: '2026-01-15T00:00:00.000Z',
  });
  service.setIssue(cycle.id, { issueId: 'todo-1', cycleId: cycle.id });
  service.setIssue(cycle.id, { issueId: 'done-1', cycleId: cycle.id });

  const first = service.scheduledTick();
  assert.equal(first.processed, 1);
  assert.equal(first.created.length, 1);
  assert.equal(first.moved, 1);
  for (let i = 0; i < 3; i += 1) {
    const again = service.scheduledTick();
    assert.equal(again.processed, 0);
    assert.equal(again.created.length, 0);
    assert.equal(again.moved, 0);
  }
  const cycles = handle.sqlite.prepare('SELECT COUNT(*) AS n FROM cycles').get() as { n: number };
  assert.equal(cycles.n, 2, '只创建一个后续周期');
  assert.equal(cycleIdForIssue(handle, 'done-1'), cycle.id, '已完成事项留在原周期');
});

test('关闭时停止调度：stopLoop 后新到期周期不再被处理', async (t) => {
  let current = new Date('2026-01-14T23:00:00.000Z');
  const { handle, service } = setup(t, { now: () => current, tickMs: 15 });
  const first = service.create({
    teamId: 'team-1',
    startsAt: '2026-01-01T00:00:00.000Z',
    endsAt: '2026-01-15T00:00:00.000Z',
  });
  service.startLoop();
  current = new Date('2026-01-15T00:00:01.000Z');
  await delay(80);
  assert.equal(
    (handle.sqlite.prepare('SELECT status FROM cycles WHERE id = ?').get(first.id) as { status: string }).status,
    'completed',
  );

  service.stopLoop();
  service.create({
    teamId: 'team-2',
    startsAt: '2026-01-15T00:00:00.000Z',
    endsAt: '2026-01-20T00:00:00.000Z',
  });
  current = new Date('2026-01-20T00:00:01.000Z');
  await delay(80);
  assert.equal(
    (handle.sqlite.prepare('SELECT status FROM cycles WHERE team_id = ?').get('team-2') as { status: string }).status,
    'active',
    '停止调度后到期周期不再被结转',
  );
});

test('两支团队独立自动结转，互不串周期', (t) => {
  const { handle, service } = setup(t, { now: () => new Date('2026-01-15T00:00:01.000Z') });
  addIssue(handle, 'team1-open', 'team-1');
  addIssue(handle, 'team2-open', 'team-2');
  const c1 = service.create({
    teamId: 'team-1',
    startsAt: '2026-01-01T00:00:00.000Z',
    endsAt: '2026-01-15T00:00:00.000Z',
  });
  const c2 = service.create({
    teamId: 'team-2',
    startsAt: '2026-01-10T00:00:00.000Z',
    endsAt: '2026-01-20T00:00:00.000Z',
  });
  service.setIssue(c1.id, { issueId: 'team1-open', cycleId: c1.id });
  service.setIssue(c2.id, { issueId: 'team2-open', cycleId: c2.id });

  const first = service.scheduledTick();
  assert.equal(first.processed, 1);
  assert.equal(first.created.length, 1);
  assert.equal(
    (handle.sqlite.prepare('SELECT team_id FROM cycles WHERE id = ?').get(first.created[0]!) as { team_id: string })?.team_id,
    'team-1',
  );
  assert.equal(cycleIdForIssue(handle, 'team2-open'), c2.id, '另一团队事项未受影响');

  // 推进到 team-2 到期：仅 team-2 被处理。
  const later = new CycleService(handle, { now: () => new Date('2026-01-20T00:00:01.000Z') });
  const second = later.scheduledTick();
  assert.equal(second.processed, 1);
  assert.equal(
    (handle.sqlite.prepare('SELECT team_id FROM cycles WHERE id = ?').get(second.created[0]!) as { team_id: string })?.team_id,
    'team-2',
  );
  assert.equal(cycleIdForIssue(handle, 'team1-open'), first.created[0], 'team-1 事项保持在其后续周期');
});

test('夏令时边界：自动结转后的下一周期仍按团队当地午夜对齐', (t) => {
  const { handle, service } = setup(t, {
    now: () => new Date('2026-03-08T06:00:00.000Z'),
    newYork: true,
  });
  addIssue(handle, 'todo-1', 'team-1');
  // 纽约 2026-03-08 02:00 进入夏令时；cycleLengthDays=7 生成起点 3/1 00:00 EST、终点 3/8 00:00 EST。
  const cycle = service.create({ teamId: 'team-1', startsAt: '2026-03-01T12:00:00.000Z', cycleLengthDays: 7 });
  assert.equal(cycle.startsAt, '2026-03-01T05:00:00.000Z');
  assert.equal(cycle.endsAt, '2026-03-08T05:00:00.000Z');
  service.setIssue(cycle.id, { issueId: 'todo-1', cycleId: cycle.id });

  const result = service.scheduledTick();
  assert.equal(result.processed, 1);
  const next = service.get(result.created[0]!);
  assert.equal(next.startsAt, '2026-03-08T05:00:00.000Z', '起点为切换当日当地 00:00（EST）');
  assert.equal(next.endsAt, '2026-03-15T04:00:00.000Z', '终点为当地 00:00（EDT），UTC 偏移随夏令时变化');
  assert.equal(cycleIdForIssue(handle, 'todo-1'), next.id);
});

test('停用周期不参与自动结转；关闭调度后所有团队都停止', (t) => {
  const { handle, service } = setup(t, { now: () => new Date('2026-01-15T00:00:01.000Z') });
  addIssue(handle, 'disabled', 'team-1');
  const disabled = service.create({
    teamId: 'team-1',
    startsAt: '2026-01-01T00:00:00.000Z',
    endsAt: '2026-01-15T00:00:00.000Z',
    enabled: false,
  });
  service.setIssue(disabled.id, { issueId: 'disabled', cycleId: disabled.id });
  assert.equal(service.scheduledTick().processed, 0, '停用的周期不结转');

  service.setPaused(true);
  addIssue(handle, 'team2-open', 'team-2');
  const team2 = service.create({
    teamId: 'team-2',
    startsAt: '2026-01-05T00:00:00.000Z',
    endsAt: '2026-01-14T00:00:00.000Z',
  });
  service.setIssue(team2.id, { issueId: 'team2-open', cycleId: team2.id });
  assert.equal(service.scheduledTick().processed, 0, '暂停时另一团队也不结转');
  service.setPaused(false);
  assert.equal(service.scheduledTick().processed, 1, '恢复后另一团队正常结转');
});

test('团队级暂停：自动调度只跳过该团队，手工按团队结转不受影响', (t) => {
  const { handle, service } = setup(t, { now: () => new Date('2026-01-15T00:00:01.000Z') });
  addIssue(handle, 'team1-open', 'team-1');
  addIssue(handle, 'team2-open', 'team-2');
  const c1 = service.create({
    teamId: 'team-1',
    startsAt: '2026-01-01T00:00:00.000Z',
    endsAt: '2026-01-15T00:00:00.000Z',
  });
  const c2 = service.create({
    teamId: 'team-2',
    startsAt: '2026-01-01T00:00:00.000Z',
    endsAt: '2026-01-14T00:00:00.000Z',
  });
  service.setIssue(c1.id, { issueId: 'team1-open', cycleId: c1.id });
  service.setIssue(c2.id, { issueId: 'team2-open', cycleId: c2.id });

  service.setTeamPaused('team-1', true);
  assert.equal(service.isTeamPaused('team-1'), true);
  assert.equal(service.isTeamPaused('team-2'), false);
  assert.equal(service.statusForTeam('team-1').teamPaused, true);
  assert.equal(service.statusForTeam('team-2').paused, false);

  const tick = service.scheduledTick();
  assert.equal(tick.processed, 1, '只处理未暂停团队');
  assert.equal(cycleIdOf(handle, 'team-1', 2), undefined, '暂停团队不自动建下一周期');
  assert.ok(cycleIdOf(handle, 'team-2', 2), '未暂停团队正常结转');

  const manual = service.rolloverForTeam('team-1');
  assert.equal(manual.processed, 1, '团队级暂停不影响显式 teamId 的手工结转');
  assert.ok(cycleIdOf(handle, 'team-1', 2));

  service.setTeamPaused('team-1', false);
  assert.equal(service.isTeamPaused('team-1'), false);
  assert.equal(service.scheduledTick().processed, 0, '恢复后重复调度幂等');
});
