import assert from 'node:assert/strict';
import test from 'node:test';
import { mapApiIssue } from '../src/features/issues/data.ts';

const base = {
  id: 'i1',
  identifier: 'DCL-42',
  title: 'T',
  state: 'todo',
  priority: 'medium',
  updatedAt: '2026-01-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
};

test('mapApiIssue：优先使用服务端 sortOrder；缺失时回退编号', () => {
  assert.equal(mapApiIssue({ ...base, sortOrder: 7 }).sortOrder, 7, '服务端顺序必须保留');
  assert.equal(mapApiIssue({ ...base, sortOrder: 3 }).sortOrder, 3);
  assert.equal(mapApiIssue(base).sortOrder, 42, '旧服务端无字段时回退标识编号');
});