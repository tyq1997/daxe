import assert from 'node:assert/strict';
import test from 'node:test';
import {
  barGeometry,
  dependencyPairs,
  filterAndSortProjects,
  fromDateKey,
  isOverdueByDate,
  milestoneGeometry,
  missingDateReason,
  normalizeAnchor,
  positionForKey,
  rangeSpan,
  shiftDateKey,
  shiftRange,
  todayKey,
  toDateKey,
} from '../src/features/projects/timeline-model.ts';

const project = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id,
  state: 'planned',
  targetAt: null as string | null,
  priority: 'none',
  ...extra,
});

test('TAN-11018：日期键按 UTC 日历日回读，切换时区不偏一天', () => {
  const original = process.env['TZ'];
  try {
    for (const zone of ['Asia/Shanghai', 'America/Los_Angeles', 'UTC']) {
      process.env['TZ'] = zone;
      assert.equal(toDateKey('2026-12-02'), '2026-12-02');
      assert.equal(toDateKey(fromDateKey('2026-12-02')), '2026-12-02');
      assert.equal(toDateKey('2026-12-02T23:30:00-08:00'), '2026-12-03');
      assert.equal(todayKey(Date.parse('2026-12-02T23:30:00.000Z')), '2026-12-02');
    }
  } finally {
    if (original === undefined) delete process.env['TZ'];
    else process.env['TZ'] = original;
  }
});

test('TAN-11018：周期归一、导航与刻度覆盖周/月/季度', () => {
  assert.equal(normalizeAnchor('2026-12-02', 'week'), '2026-11-30');
  assert.equal(normalizeAnchor('2026-12-02', 'month'), '2026-12-01');
  assert.equal(normalizeAnchor('2026-12-02', 'quarter'), '2026-10-01');
  assert.equal(shiftRange('2026-12-02', 'week', 1), '2026-12-07');
  assert.equal(shiftRange('2026-01-31', 'month', 1), '2026-02-01');
  assert.equal(shiftRange('2026-12-02', 'quarter', -1), '2026-07-01');

  const week = rangeSpan('2026-12-02', 'week');
  assert.equal(week.ticks.length, 7);
  assert.equal(week.startKey, '2026-11-30');
  assert.equal(week.endKey, '2026-12-06');
  assert.equal(week.label, '2026-11-30 ~ 2026-12-06');
  assert.equal(rangeSpan('2026-12-02', 'month').ticks[0]?.label, 'W1');
  assert.deepEqual(rangeSpan('2026-12-02', 'quarter').ticks.map((tick) => tick.label), ['10月', '11月', '12月']);
  assert.ok(Math.abs(positionForKey('2026-12-03', week) - (300 / 7)) < 0.01);
  assert.equal(shiftDateKey('2026-12-01', -1), '2026-11-30');
});

test('TAN-11018：列表与时间线共用筛选和排序', () => {
  const projects = [
    project('a', { name: 'Alpha', state: 'in_progress', targetAt: '2026-12-03T00:00:00.000Z' }),
    project('b', { name: 'Beta', state: 'planned', targetAt: '2026-12-01T00:00:00.000Z', priority: 'high' }),
    project('c', { name: 'Gamma', state: 'done', targetAt: null }),
  ];
  assert.deepEqual(
    filterAndSortProjects(projects, { query: '', state: 'all', sort: 'target' }).map((item) => item.id),
    ['b', 'a', 'c'],
  );
  assert.deepEqual(
    filterAndSortProjects(projects, { query: 'alp', state: 'in_progress', sort: 'name' }).map((item) => item.id),
    ['a'],
  );
  assert.deepEqual(
    filterAndSortProjects(projects, { query: '', state: 'planned', sort: 'priority' }).map((item) => item.id),
    ['b'],
  );
});

test('TAN-11018：缺日期与延期规则明确，条带和里程碑按日期定位', () => {
  const span = rangeSpan('2026-12-02', 'week');
  const scheduled = project('a', {
    startAt: '2026-12-01T00:00:00.000Z', targetAt: '2026-12-03T00:00:00.000Z', state: 'in_progress',
  });
  assert.equal(missingDateReason(scheduled), null);
  assert.equal(missingDateReason(project('b')), '缺少开始日期与目标日期');
  assert.equal(missingDateReason(project('c', { targetAt: '2026-12-04T00:00:00.000Z' })), '缺少开始日期');
  assert.equal(isOverdueByDate(project('d', { targetAt: '2026-12-01T00:00:00.000Z' }), '2026-12-02'), true);
  assert.equal(isOverdueByDate(project('e', { targetAt: '2026-12-01T00:00:00.000Z', state: 'done' },), '2026-12-02'), false);
  assert.equal(isOverdueByDate(project('f'), '2026-12-02'), false);

  const geometry = barGeometry(scheduled, span);
  assert.ok(geometry);
  assert.equal(geometry.startKey, '2026-12-01');
  assert.ok(Math.abs(geometry.left - (100 / 7)) < 0.01);
  assert.ok(Math.abs(geometry.width - (300 / 7)) < 0.01);
  assert.equal(barGeometry(project('g'), span), null);
  assert.ok(Math.abs((milestoneGeometry('2026-12-03T00:00:00.000Z', span) ?? 0) - (300 / 7)) < 0.01);
  assert.equal(milestoneGeometry(null, span), null);
});

test('TAN-11018：依赖连线只取两端可见且不重复', () => {
  const details = {
    a: { dependencies: { items: [
      { id: 'r1', projectId: 'a', relatedProjectId: 'b', direction: 'blocked_by' },
      { id: 'r2', projectId: 'a', relatedProjectId: 'c', direction: 'blocks' },
    ] } },
    b: { dependencies: { items: [
      { id: 'r1', projectId: 'b', relatedProjectId: 'a', direction: 'blocks' },
    ] } },
  };
  assert.deepEqual(dependencyPairs(['a', 'b'], details), [
    { id: 'r1', fromId: 'b', toId: 'a' },
  ]);
  assert.deepEqual(dependencyPairs(['a', 'b', 'c'], details).map((pair) => pair.id), ['r1', 'r2']);
});
