import assert from 'node:assert/strict';
import test from 'node:test';
import { createCyclesApi, type CycleRecord } from '../src/features/cycles/api.ts';
import { groupCycles, progressPercent } from '../src/features/cycles/view.ts';
import { mapApiIssue } from '../src/features/issues/data.ts';

const cycle = (id: string, status: CycleRecord['status'], startsAt: string): CycleRecord => ({
  id,
  teamId: 'team-1',
  name: `Cycle ${id}`,
  number: Number(id),
  startsAt,
  endsAt: '2026-01-15T00:00:00.000Z',
  timezone: 'Asia/Shanghai',
  status,
  enabled: true,
  carryoverRule: 'rollover',
  issueCount: 4,
  completedCount: 1,
  progress: 0.25,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  version: 1,
});

test('周期按当前/未来/历史分组，历史按时间倒序', () => {
  const groups = groupCycles([
    cycle('3', 'active', '2026-03-01T00:00:00.000Z'),
    cycle('1', 'completed', '2026-01-01T00:00:00.000Z'),
    cycle('4', 'upcoming', '2026-04-01T00:00:00.000Z'),
    cycle('2', 'completed', '2026-02-01T00:00:00.000Z'),
  ]);
  assert.deepEqual(groups.active.map((c) => c.id), ['3']);
  assert.deepEqual(groups.upcoming.map((c) => c.id), ['4']);
  assert.deepEqual(groups.history.map((c) => c.id), ['2', '1']);
  assert.equal(progressPercent(cycle('5', 'active', '2026-01-01T00:00:00.000Z')), 25);
});

test('CyclesApi：list/create/setIssue/history 走正确路径', async () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const api = createCyclesApi({
    get: async (path) => {
      calls.push({ method: 'get', path });
      if (path.includes('/history')) return { items: [{ id: 'h1', kind: 'cycle.created', actorId: 'u1', reason: null, createdAt: 'x' }] };
      return { items: [cycle('1', 'active', '2026-01-01T00:00:00.000Z')] };
    },
    post: async (path, body) => {
      calls.push({ method: 'post', path, body });
      return cycle('1', 'active', '2026-01-01T00:00:00.000Z');
    },
    patch: async (path, body) => {
      calls.push({ method: 'patch', path, body });
      return cycle('1', 'active', '2026-01-01T00:00:00.000Z');
    },
  });
  const list = await api.list('team-1');
  assert.equal(list.length, 1);
  await api.create('team-1', {});
  await api.setIssue('c1', 'i1', 'c1');
  await api.setIssue('c1', 'i1', null);
  const history = await api.history('c1');
  assert.equal(history.length, 1);
  assert.deepEqual(calls.map((c) => c.path), [
    '/api/cycles?teamId=team-1',
    '/api/cycles',
    '/api/cycles/c1/issues',
    '/api/cycles/c1/issues',
    '/api/cycles/c1/history',
  ]);
  assert.deepEqual(calls[3]?.body, { issueId: 'i1', cycleId: null, reason: undefined });
});

test('API issue 行的 cycleId 进入 IssueRow', () => {
  const issue = mapApiIssue({
    id: 'i1',
    identifier: 'ONE-1',
    title: 'T',
    state: 'todo',
    priority: 'none',
    teamId: 'team-1',
    cycleId: 'c1',
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
  });
  assert.equal(issue.cycleId, 'c1');
});
