import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { buildApp } from '../../server/src/app.ts';
import { closeDatabase, openDatabase } from '../../server/src/db/client.ts';
import { migrateDatabase } from '../../server/src/db/migrate.ts';
import { createApiClient } from '../src/lib/api.ts';
import { ProjectsApi } from '../src/features/projects/api.ts';
import {
  projectDependencyError,
  renderProjectDetail,
} from '../src/features/projects/view.ts';

test('TAN-11016：错误反馈覆盖自身引用、重复、循环与越权', () => {
  assert.equal(projectDependencyError('项目不能依赖自身'), '不能添加项目自身的依赖');
  assert.equal(projectDependencyError('依赖关系已存在，请勿重复添加'), '该依赖关系已存在，请勿重复添加');
  assert.equal(projectDependencyError('依赖关系会形成循环，请调整后重试'), '该依赖会形成循环，请调整后再添加');
  assert.equal(projectDependencyError('项目不存在：secret'), '项目不存在或无权访问该项目');
  assert.equal(projectDependencyError('没有权限'), '没有权限执行该操作');
  assert.equal(projectDependencyError('网络异常'), '网络异常');
});

test('TAN-11016：项目详情渲染被阻塞/阻塞两列、状态日期与移除入口', () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>');
  const { window } = dom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Event = window.Event as unknown as typeof Event;
  const root = window.document.querySelector<HTMLElement>('#app') as HTMLElement;
  renderProjectDetail(
    root,
    {
      id: 'a', name: 'Alpha', slug: 'alpha', state: 'in_progress', priority: 'none', health: 'on_track',
      leadId: null, startAt: null, targetAt: null, version: 1,
      issueCounts: { total: 0, done: 0, canceled: 0 }, progressPercent: 0,
      milestones: [],
      dependencies: {
        items: [
          {
            id: 'r1', projectId: 'a', relatedProjectId: 'b', direction: 'blocked_by',
            name: 'Beta', slug: 'beta', state: 'completed', priority: 'none', health: 'on_track',
            startAt: null, targetAt: '2026-08-01T00:00:00.000Z', archived: true, createdAt: '',
          },
        ],
        blockedBy: [
          {
            id: 'r1', projectId: 'a', relatedProjectId: 'b', direction: 'blocked_by',
            name: 'Beta', slug: 'beta', state: 'completed', priority: 'none', health: 'on_track',
            startAt: null, targetAt: '2026-08-01T00:00:00.000Z', archived: true, createdAt: '',
          },
        ],
        blocks: [],
      },
    },
    [],
  );

  assert.equal(root.querySelectorAll('[data-dependency-group="blockedBy"] .project-dependency-item').length, 1);
  assert.equal(root.querySelectorAll('[data-dependency-group="blocks"] .project-dependency-item').length, 0);
  assert.match(root.querySelector('[data-dependency-group="blockedBy"]')?.textContent ?? '', /Beta/);
  assert.match(root.querySelector('[data-dependency-group="blockedBy"]')?.textContent ?? '', /已完成 · 已归档/);
  assert.match(root.querySelector('[data-dependency-group="blockedBy"]')?.textContent ?? '', /2026-08-01/);
  assert.ok(root.querySelector('.project-dependency-remove[data-relation-id="r1"]'));
  assert.ok(root.querySelector('input[aria-label="搜索依赖项目"]'));
  assert.equal(root.querySelector('[data-dependency-count]')?.textContent, '1 条依赖');
  assert.match(root.querySelector('.project-dependency-add select')?.textContent ?? '', /本项目被阻塞于/);
  dom.window.close();
});

test('TAN-11016 联调：添加后两端刷新方向一致，移除后两端同步清空', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-web-deps-'));
  const dbPath = join(dir, 'web.db');
  const seed = openDatabase(dbPath);
  migrateDatabase(seed);
  for (const [id, name, slug] of [['a', 'Alpha', 'alpha'], ['b', 'Beta', 'beta'], ['c', 'Gamma', 'gamma']]) {
    seed.sqlite.prepare("insert into projects (id,name,slug,state,version) values (?,?,?,'planned',1)").run(id, name, slug);
  }
  closeDatabase(seed);

  const app = buildApp({ env: { AUTH_TOKEN: 'dev-token', LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath } });
  try {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    assert.ok(address && typeof address === 'object');
    const api = new ProjectsApi(createApiClient({
      baseUrl: `http://127.0.0.1:${address.port}`, onError: () => {}, getToken: () => 'dev-token',
    }));

    // 页面搜索选择器的数据源：按名称/slug 过滤，且不泄漏无关项目。
    assert.deepEqual((await api.list(null, 'alp')).map((project) => project.id), ['a']);
    assert.deepEqual((await api.list(null, 'beta')).map((project) => project.id), ['b']);

    const edge = await api.addDependency('a', { relatedProjectId: 'b', direction: 'blocked_by' });
    const detailA = await api.detail('a');
    const detailB = await api.detail('b');
    assert.deepEqual(detailA.dependencies?.blockedBy.map((item) => item.id), [edge.id]);
    assert.deepEqual(detailB.dependencies?.blocks.map((item) => item.id), [edge.id]);
    assert.equal(detailB.dependencies?.blocks[0]?.relatedProjectId, 'a');
    assert.equal((await api.dependencies('a')).items[0]?.direction, 'blocked_by');
    assert.equal((await api.dependencies('b')).items[0]?.direction, 'blocks');

    await assert.rejects(
      () => api.addDependency('a', { relatedProjectId: 'b', direction: 'blocked_by' }),
      (error: unknown) => projectDependencyError(String(error)) === '该依赖关系已存在，请勿重复添加',
    );
    await assert.rejects(
      () => api.addDependency('a', { relatedProjectId: 'a', direction: 'blocks' }),
      (error: unknown) => projectDependencyError(String(error)) === '不能添加项目自身的依赖',
    );
    await api.addDependency('b', { relatedProjectId: 'c', direction: 'blocked_by' });
    await assert.rejects(
      () => api.addDependency('c', { relatedProjectId: 'a', direction: 'blocked_by' }),
      (error: unknown) => projectDependencyError(String(error)) === '该依赖会形成循环，请调整后再添加',
    );

    // 从 B 端移除，A/B 两端重新读取都为空。
    await api.removeDependency('b', edge.id);
    assert.deepEqual((await api.dependencies('a')).items, []);
    assert.equal((await api.dependencies('b')).items.length, 1, '另一条 b→c 链路仍在');
    const updates = await api.updates('a');
    assert.ok(updates.some((item) => item.kind === 'dependency_added'));
    assert.ok(updates.some((item) => item.kind === 'dependency_removed'));
  } finally {
    await app.close();
  }
});
