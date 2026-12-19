import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildApp } from '../../server/src/app.ts';
import { closeDatabase, openDatabase } from '../../server/src/db/client.ts';
import { migrateDatabase } from '../../server/src/db/migrate.ts';
import { createApiClient } from '../src/lib/api.ts';
import { ApiIssueSource, mapApiIssue, sortOrderFromIdentifier } from '../src/features/issues/data.ts';
import { applyFilters } from '../src/features/issues/filters/model.ts';
import { groupIssues } from '../src/features/issues/filters/grouping.ts';
import { EMPTY_FILTERS } from '../src/features/issues/types.ts';

test('mapApiIssue：labelIds 不丢，sortOrder 从 DCL 编号推导', () => {
  const mapped = mapApiIssue({
    id: 'i-1',
    identifier: 'DCL-42',
    title: '带标签',
    state: 'todo',
    priority: 'high',
    assigneeType: 'agent',
    assigneeId: 'a1',
    labelIds: ['lbl-fe', 'lbl-be'],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });

  assert.deepEqual(mapped.labelIds, ['lbl-fe', 'lbl-be']);
  assert.equal(mapped.sortOrder, 42);
  assert.deepEqual(mapped.assignee, { type: 'agent', id: 'a1' });
  assert.equal(sortOrderFromIdentifier('DCL-7'), 7);
  assert.equal(sortOrderFromIdentifier('not-a-number'), Number.MAX_SAFE_INTEGER);
});

test('label 分组与筛选：真实 labelIds 命中，不再落 __none__', () => {
  const rows = [
    mapApiIssue({
      id: 'a',
      identifier: 'DCL-1',
      title: 'a',
      state: 'todo',
      priority: 'medium',
      labelIds: ['lbl-fe'],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }),
    mapApiIssue({
      id: 'b',
      identifier: 'DCL-2',
      title: 'b',
      state: 'todo',
      priority: 'medium',
      labelIds: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }),
  ];

  const groups = groupIssues(rows, 'label');
  assert.equal(groups.some((group) => group.key === 'lbl-fe'), true);

  const filtered = applyFilters(rows, { ...EMPTY_FILTERS, labelIds: ['lbl-fe'] });
  assert.deepEqual(filtered.map((item) => item.id), ['a']);
});

test('联调：真实 /api/issues 带 label 的 issue，列表源/分组/筛选都命中', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-iv-'));
  const dbPath = join(dir, 'daex.db');

  // 同一路径先建库/迁移/插入 team+label，server 再通过 DAEX_DB_PATH 打开这个文件。
  const seed = openDatabase(dbPath);
  migrateDatabase(seed);
  seed.sqlite
    .prepare("insert into teams (id, name, key) values ('team-t', 'Team T', 'DCL')")
    .run();
  seed.sqlite
    .prepare(
      "insert into labels (id, name, color, team_id) values ('lbl-fe', 'Frontend', '#B4457A', 'team-t')",
    )
    .run();
  closeDatabase(seed);

  const app = buildApp({
    env: { DAEX_ALLOW_NO_AUTH: '1', LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath },
  });
  try {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const created = await app.inject({
      method: 'POST',
      url: '/api/issues',
      payload: { teamId: 'team-t', title: '带标签的任务', labelIds: ['lbl-fe'] },
    });
    assert.equal(created.statusCode, 201, created.body);

    const source = new ApiIssueSource(createApiClient({ baseUrl, onError: () => {} }));
    const rows = await source.load();
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0]?.labelIds, ['lbl-fe'], '真实 API 的 labelIds 必须映射到列表行');

    const groups = groupIssues(rows, 'label');
    assert.equal(groups.some((group) => group.key === 'lbl-fe'), true, 'label 分组应命中');

    const filtered = applyFilters(rows, { ...EMPTY_FILTERS, labelIds: ['lbl-fe'] });
    assert.equal(filtered.length, 1, 'label 筛选应命中');
  } finally {
    await app.close();
  }
});