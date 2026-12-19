import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { CycleService } from './service.ts';
import { CycleServiceError } from './schemas.ts';

function setup(t: TestContext, now: () => Date): DbHandle {
  const dir = mkdtempSync(join(tmpdir(), 'daex-cycles-'));
  const handle = openDatabase(join(dir, 'daex.db'));
  t.after(() => {
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows 句柄 */
    }
  });
  migrateDatabase(handle);
  handle.sqlite
    .prepare(
      `INSERT INTO teams (id,name,key,timezone,cycle_length_days)
       VALUES ('team-1','One','ONE','America/New_York',14),
              ('team-2','Two','TWO','Asia/Shanghai',7)`,
    )
    .run();
  // 注入 now 供 rollover 使用（service 构造时传）。
  void now;
  return handle;
}

function addIssue(handle: DbHandle, id: string, teamId: string, state = 'todo'): void {
  handle.sqlite
    .prepare(
      `INSERT INTO issues (id,identifier,title,state,priority,creator_type,creator_id,team_id,version)
       VALUES (?,?, 'T',?,'medium','user','u1',?,1)`,
    )
    .run(id, id.toUpperCase(), state, teamId);
}

test('周期边界按团队时区计算，跨夏令时切换日仍为当地午夜', (t) => {
  const handle = setup(t, () => new Date('2026-03-08T12:00:00.000Z'));
  // 纽约 2026-03-08 是 DST 开始日（本地 02:00 → 03:00）。
  const service = new CycleService(handle, { now: () => new Date('2026-03-08T12:00:00.000Z') });
  const cycle = service.create({
    teamId: 'team-1',
    startsAt: '2026-03-08T12:00:00.000Z',
    cycleLengthDays: 1,
  });
  // 起始应是纽约当地 3/8 00:00 = UTC 05:00（DST 已生效）；结束 3/9 00:00 = UTC 04:00。
  assert.equal(cycle.startsAt, '2026-03-08T05:00:00.000Z');
  assert.equal(cycle.endsAt, '2026-03-09T04:00:00.000Z');
  assert.equal(cycle.timezone, 'America/New_York');
  assert.equal(cycle.number, 1);
});

test('周期边界：夏令时结束日同样对齐当地午夜', (t) => {
  const handle = setup(t, () => new Date('2026-11-01T12:00:00.000Z'));
  const service = new CycleService(handle, { now: () => new Date('2026-11-01T12:00:00.000Z') });
  const cycle = service.create({
    teamId: 'team-1',
    startsAt: '2026-11-01T12:00:00.000Z',
    cycleLengthDays: 1,
  });
  // 纽约 11/1 是 DST 结束日（本地 02:00 回拨），当地 00:00 = UTC 04:00；次日 00:00 = UTC 05:00。
  assert.equal(cycle.startsAt, '2026-11-01T04:00:00.000Z');
  assert.equal(cycle.endsAt, '2026-11-02T05:00:00.000Z');
});

test('加入/移除事项：同团队校验、进度统计、变更历史', (t) => {
  const handle = setup(t, () => new Date('2026-01-05T00:00:00.000Z'));
  addIssue(handle, 'i1', 'team-1', 'todo');
  addIssue(handle, 'i2', 'team-1', 'done');
  addIssue(handle, 'i3', 'team-2', 'todo');
  const service = new CycleService(handle, { now: () => new Date('2026-01-05T00:00:00.000Z') });
  const cycle = service.create({ teamId: 'team-1', startsAt: '2026-01-01T00:00:00.000Z', cycleLengthDays: 14 });

  service.setIssue(cycle.id, { issueId: 'i1', cycleId: cycle.id });
  service.setIssue(cycle.id, { issueId: 'i2', cycleId: cycle.id, reason: '纳入周期' });
  assert.throws(
    () => service.setIssue(cycle.id, { issueId: 'i3', cycleId: cycle.id }),
    /不属于同一团队/,
  );
  const view = service.get(cycle.id);
  assert.equal(view.issueCount, 2);
  assert.equal(view.completedCount, 1);
  assert.equal(view.progress, 0.5);
  const history = service.history(cycle.id);
  assert.ok(history.some((h) => h.kind === 'cycle.issue_added' && h.reason === '纳入周期'));

  service.setIssue(cycle.id, { issueId: 'i1', cycleId: null, reason: '移出' });
  assert.equal(service.get(cycle.id).issueCount, 1);
});

test('自动结转：重跑幂等、两团队不串、已完成事项不误结转', (t) => {
  const handle = setup(t, () => new Date('2026-01-15T00:00:00.000Z'));
  addIssue(handle, 'todo-1', 'team-1', 'todo');
  addIssue(handle, 'done-1', 'team-1', 'done');
  addIssue(handle, 'other-team', 'team-2', 'todo');
  const now = () => new Date('2026-01-15T00:00:00.000Z');
  const service = new CycleService(handle, { now });

  const c1 = service.create({ teamId: 'team-1', startsAt: '2026-01-01T00:00:00.000Z', cycleLengthDays: 14 });
  // team-2 一个仍在进行中的周期，不应被结转。
  const c2 = service.create({ teamId: 'team-2', startsAt: '2026-01-10T00:00:00.000Z', cycleLengthDays: 7 });
  service.setIssue(c1.id, { issueId: 'todo-1', cycleId: c1.id });
  service.setIssue(c1.id, { issueId: 'done-1', cycleId: c1.id });
  service.setIssue(c2.id, { issueId: 'other-team', cycleId: c2.id });

  const first = service.rolloverInternal({ now: '2026-01-15T00:00:00.000Z' });
  assert.equal(first.processed, 1, '只有到期的 team-1 周期被处理');
  assert.equal(first.created.length, 1, '创建了下一周期');
  assert.equal(first.moved, 1, '只有未完成事项被结转');

  const nextCycleId = first.created[0]!;
  const next = service.get(nextCycleId);
  assert.equal(next.teamId, 'team-1');
  const movedIssues = handle.sqlite
    .prepare('SELECT id FROM issues WHERE cycle_id = ?')
    .all(nextCycleId) as Array<{ id: string }>;
  assert.deepEqual(movedIssues.map((r) => r.id), ['todo-1']);
  // 已完成事项留在原周期。
  const doneStill = handle.sqlite.prepare('SELECT cycle_id FROM issues WHERE id = ?').get('done-1') as {
    cycle_id: string;
  };
  assert.equal(doneStill.cycle_id, c1.id);
  // 另一团队事项未被触碰。
  const otherStill = handle.sqlite.prepare('SELECT cycle_id FROM issues WHERE id = ?').get('other-team') as {
    cycle_id: string;
  };
  assert.equal(otherStill.cycle_id, c2.id);

  const second = service.rolloverInternal({ now: '2026-01-15T00:00:00.000Z' });
  assert.equal(second.processed, 0, '重跑不再处理已完成的周期（幂等）');
  assert.equal(second.created.length, 0);
  assert.equal(second.moved, 0);
});

test('停用周期不参与结转；carryover=none 不创建下一周期', (t) => {
  const handle = setup(t, () => new Date('2026-01-15T00:00:00.000Z'));
  addIssue(handle, 'i1', 'team-1', 'todo');
  const service = new CycleService(handle, { now: () => new Date('2026-01-15T00:00:00.000Z') });
  const disabled = service.create({ teamId: 'team-1', startsAt: '2026-01-01T00:00:00.000Z', cycleLengthDays: 14, enabled: false });
  service.setIssue(disabled.id, { issueId: 'i1', cycleId: disabled.id });
  const result = service.rolloverInternal({ now: '2026-01-15T00:00:00.000Z' });
  assert.equal(result.processed, 0, '停用周期不处理');

  const noneCycle = service.create({ teamId: 'team-1', startsAt: '2026-01-01T00:00:00.000Z', cycleLengthDays: 14, carryoverRule: 'none' });
  const result2 = service.rolloverInternal({ now: '2026-01-15T00:00:00.000Z' });
  assert.equal(result2.processed, 1);
  assert.equal(result2.created.length, 0, 'carryover=none 不创建下一周期');
  assert.ok(noneCycle.id);
});

test('跨团队读取周期不存在时抛 NOT_FOUND', (t) => {
  const handle = setup(t, () => new Date('2026-01-05T00:00:00.000Z'));
  const service = new CycleService(handle, { now: () => new Date('2026-01-05T00:00:00.000Z') });
  assert.throws(() => service.get('missing'), (error: unknown) => {
    assert.ok(error instanceof CycleServiceError);
    assert.equal(error.code, 'NOT_FOUND');
    return true;
  });
});

test('移除事项校验当前归属：从 A 移到 B 后，用 A 的旧数据移除被拒且 B 归属保持', (t) => {
  const handle = setup(t, () => new Date('2026-01-05T00:00:00.000Z'));
  addIssue(handle, 'i1', 'team-1', 'todo');
  const service = new CycleService(handle, { now: () => new Date('2026-01-05T00:00:00.000Z') });
  const cycleA = service.create({ teamId: 'team-1', startsAt: '2026-01-01T00:00:00.000Z', cycleLengthDays: 14 });
  const cycleB = service.create({ teamId: 'team-1', startsAt: '2026-01-15T00:00:00.000Z', cycleLengthDays: 14 });

  // 先加入 A，再移到 B。
  service.setIssue(cycleA.id, { issueId: 'i1', cycleId: cycleA.id });
  assert.equal(service.get(cycleA.id).issueCount, 1);
  service.setIssue(cycleB.id, { issueId: 'i1', cycleId: cycleB.id, reason: '顺延到下个周期' });
  assert.equal(service.get(cycleA.id).issueCount, 0);
  assert.equal(service.get(cycleB.id).issueCount, 1);

  // 用 A 页面上的旧数据（cycleId=null 表示移除）再点移除：必须 409。
  assert.throws(
    () => service.setIssue(cycleA.id, { issueId: 'i1', cycleId: null }),
    (error: unknown) => {
      const e = error as { code?: string; message?: string; details?: { actualCycleId?: string } };
      return (
        e.code === 'CONFLICT' &&
        /已不属于该周期/.test(e.message ?? '') &&
        e.details?.actualCycleId === cycleB.id
      );
    },
  );
  // B 的归属保持不变（移除失败不得产生任何写入）。
  const current = handle.sqlite.prepare('SELECT cycle_id AS cycleId FROM issues WHERE id = ?').get('i1') as {
    cycleId: string | null;
  };
  assert.equal(current.cycleId, cycleB.id);
  assert.equal(service.get(cycleB.id).issueCount, 1);

  // 正常路径：在 B 上移除仍可成功；重复移除（归属已为 null）保持幂等不报错。
  service.setIssue(cycleB.id, { issueId: 'i1', cycleId: null, reason: '完成' });
  assert.equal(service.get(cycleB.id).issueCount, 0);
  service.setIssue(cycleB.id, { issueId: 'i1', cycleId: null });
});
