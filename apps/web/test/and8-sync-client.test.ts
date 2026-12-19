import assert from 'node:assert/strict';
import test from 'node:test';
import { SyncEngine, type SyncApi, type SyncMutationLike } from '../src/lib/sync/engine.ts';
import { SyncIdMap } from '../src/lib/sync/id-map.ts';
import { FirstImportController, type FirstImportApi } from '../src/lib/sync/first-import.ts';

function memoryStorage(): {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
} {
  const map = new Map<string, string>();
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v) };
}

function mutation(overrides: Partial<SyncMutationLike> = {}): SyncMutationLike {
  return {
    id: 'm1',
    entityType: 'issue',
    entityId: 'local-1',
    op: 'update',
    fields: { title: '本地标题' },
    baseVersion: 1,
    clientAt: '2026-01-01T00:00:01.000Z',
    deviceId: 'pc',
    clientId: 'pc-1',
    ...overrides,
  };
}

function memoryApi(): SyncApi & {
  pushes: SyncMutationLike[][];
  failPush: boolean;
  pullResult: Awaited<ReturnType<SyncApi['pull']>>;
} {
  const api: SyncApi & {
    pushes: SyncMutationLike[][];
    failPush: boolean;
    pullResult: Awaited<ReturnType<SyncApi['pull']>>;
  } = {
    pushes: [],
    failPush: false,
    pullResult: { changes: [], nextCursor: 0, hasMore: false },
    async push(input) {
      if (api.failPush) throw new Error('offline');
      api.pushes.push([...input.mutations]);
      return {
        applied: input.mutations.length,
        cursor: 0,
        results: input.mutations.map((item) => ({ mutationId: item.id, ok: true })),
      };
    },
    async pull() {
      return api.pullResult;
    },
  };
  return api;
}

test('SyncIdMap 双向映射持久化，并可被新的实例恢复', () => {
  const storage = memoryStorage();
  const map = new SyncIdMap(storage);
  map.link('issue', 'local-1', 'cloud-1');
  map.link('issue', 'local-2', 'cloud-2');
  assert.equal(map.toCloud('issue', 'local-1'), 'cloud-1');
  assert.equal(map.toLocal('issue', 'cloud-2'), 'local-2');
  const restored = new SyncIdMap(storage);
  assert.equal(restored.toCloud('issue', 'local-2'), 'cloud-2');
  assert.equal(restored.list().length, 2);
});

test('首次导入：分页预览、确认后记录 ID 映射、取消不写', async () => {
  const storage = memoryStorage();
  const idMap = new SyncIdMap(storage);
  const calls: string[] = [];
  const api: FirstImportApi = {
    async exportLocal(_teamId, options = {}) {
      calls.push(`export:${options.offset ?? 0}`);
      if ((options.offset ?? 0) === 0) {
        return {
          items: [
            { entityType: 'issue', localId: 'local-1', localVersion: 1, fields: { title: '一' } },
            { entityType: 'issue', localId: 'local-2', localVersion: 1, fields: { title: '二' } },
          ],
          hasMore: true,
        };
      }
      return {
        items: [
          { entityType: 'issue', localId: 'local-3', localVersion: 1, fields: { title: '三' } },
        ],
        hasMore: false,
      };
    },
    async preview(input) {
      calls.push(`preview:${input.items.length}`);
      return {
        previewToken: 'token-1',
        teamId: input.teamId,
        counts: { create: 3, link: 0, update: 0, skip: 0, conflict: 0, error: 0 },
        items: input.items.map((item) => ({
          entityType: 'issue',
          localId: item.localId,
          localVersion: 1,
          action: 'create',
        })),
      };
    },
    async apply(input) {
      calls.push(`apply:${input.previewToken}:${input.items.length}`);
      return {
        applied: 3,
        created: 3,
        linked: 0,
        updated: 0,
        skipped: 0,
        conflict: 0,
        results: input.items.map((item, index) => ({
          entityType: 'issue',
          localId: item.localId,
          action: 'create',
          cloudId: `cloud-${index + 1}`,
        })),
      };
    },
  };
  const controller = new FirstImportController({ api, idMap, clientId: 'pc-1', pageSize: 2 });
  const preview = await controller.preview('team-1');
  assert.equal(preview.counts.create, 3);
  assert.deepEqual(calls, ['export:0', 'export:2', 'preview:3']);
  assert.equal(idMap.list().length, 0, '预览阶段不写映射');

  const result = await controller.confirm();
  assert.equal(result.created, 3);
  assert.equal(idMap.toCloud('issue', 'local-1'), 'cloud-1');
  assert.equal(idMap.toCloud('issue', 'local-3'), 'cloud-3');
  assert.equal(controller.currentPreview(), null);

  // 取消路径：预览后 cancel，不应调用 apply。
  calls.length = 0;
  await controller.preview('team-1');
  controller.cancel();
  assert.deepEqual(calls, ['export:0', 'export:2', 'preview:3']);
  assert.equal(controller.currentPreview(), null);
});

test('断网编辑重连：先 pull 发现冲突，不推本地、不静默覆盖；选云端清空本地修改', async () => {
  const storage = memoryStorage();
  const idMap = new SyncIdMap(storage);
  idMap.link('issue', 'local-1', 'cloud-1');
  const api = memoryApi();
  api.pullResult = {
    changes: [
      {
        seq: 7,
        entityType: 'issue',
        entityId: 'cloud-1',
        op: 'update',
        fields: { title: '手机更新' },
        version: 2,
        clientAt: '2026-01-01T00:00:02.000Z',
      },
    ],
    nextCursor: 7,
    hasMore: false,
  };
  const now = Date.parse('2026-01-01T00:00:03.000Z');
  const applied: string[] = [];
  const engine = new SyncEngine({
    api,
    storage,
    idMap,
    clientId: 'pc-1',
    deviceId: 'pc',
    now: () => now,
    onChanges: (changes) => applied.push(...changes.map((item) => String(item.fields['title']))),
  });
  engine.enqueue(mutation());
  assert.equal(engine.pending(), 1);

  const result = await engine.syncNow();
  assert.equal(result.conflicts, 1);
  assert.equal(engine.currentStatus(), 'conflict');
  assert.equal(api.pushes.length, 0, '冲突未选择前不得 push，避免覆盖手机更新');
  assert.deepEqual(applied, [], '冲突字段不得直接应用到本地列表');
  const conflicts = engine.listConflicts();
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0]!.field, 'title');
  assert.equal(conflicts[0]!.localValue, '本地标题');
  assert.equal(conflicts[0]!.remoteValue, '手机更新');

  const resolved = engine.resolveConflict(conflicts[0]!.id, 'remote');
  assert.ok(resolved);
  assert.equal(engine.pending(), 0);
  assert.equal(engine.listConflicts().length, 0);
  assert.deepEqual(resolved!.remote?.fields, { title: '手机更新' });
  assert.deepEqual(applied, ['手机更新'], '选择云端后才把远端值应用到本地列表');
  assert.equal(engine.currentStatus(), 'idle');
});

test('冲突选保留本地：重基版本后推送本地值，不被旧 baseVersion 卡住', async () => {
  const storage = memoryStorage();
  const idMap = new SyncIdMap(storage);
  idMap.link('issue', 'local-1', 'cloud-1');
  const api = memoryApi();
  api.pullResult = {
    changes: [
      {
        seq: 8,
        entityType: 'issue',
        entityId: 'cloud-1',
        op: 'update',
        fields: { title: '手机更新' },
        version: 3,
        clientAt: '2026-01-01T00:00:02.000Z',
      },
    ],
    nextCursor: 8,
    hasMore: false,
  };
  const now = Date.parse('2026-01-01T00:00:04.000Z');
  const engine = new SyncEngine({
    api,
    storage,
    idMap,
    clientId: 'pc-1',
    deviceId: 'pc',
    now: () => now,
  });
  engine.enqueue(mutation({ clientAt: '2026-01-01T00:00:01.000Z' }));
  await engine.syncNow();
  const conflict = engine.listConflicts()[0]!;
  const resolved = engine.resolveConflict(conflict.id, 'local');
  assert.equal(resolved?.mutation?.baseVersion, 3);
  assert.equal(resolved?.mutation?.clientAt, '2026-01-01T00:00:04.000Z');
  const flushed = await engine.flush();
  assert.equal(flushed.pushed, 1);
  assert.equal(api.pushes.length, 1);
  assert.equal(api.pushes[0]![0]!.fields['title'], '本地标题');
});

test('失败重试：错误保留在 failed 列表，retry 后重新推送成功', async () => {
  const storage = memoryStorage();
  const api = memoryApi();
  api.failPush = true;
  let now = 1000;
  const engine = new SyncEngine({
    api,
    storage,
    clientId: 'pc-1',
    deviceId: 'pc',
    now: () => now,
    baseBackoffMs: 100,
  });
  engine.enqueue(mutation());
  const first = await engine.flush();
  assert.equal(first.failed, 1);
  assert.equal(engine.pending(), 1);
  assert.equal(engine.failed().length, 1);
  assert.match(engine.failed()[0]!.error, /offline/);

  api.failPush = false;
  const retried = engine.retry();
  assert.equal(retried, 1);
  now += 1000;
  const second = await engine.flush();
  assert.equal(second.pushed, 1);
  assert.equal(engine.pending(), 0);
  assert.equal(engine.failed().length, 0);
});

test('手机更新经 pull 映射回本地 ID 后，PC 列表模型立即更新', async () => {
  const idMap = new SyncIdMap(memoryStorage());
  idMap.link('issue', 'local-1', 'cloud-1');
  const list = new Map<string, { id: string; title: string; version: number }>([
    ['local-1', { id: 'local-1', title: 'PC 旧标题', version: 1 }],
  ]);
  const engine = new SyncEngine({
    api: memoryApi(),
    storage: memoryStorage(),
    idMap,
    clientId: 'pc-1',
    deviceId: 'pc',
    onChanges: (changes) => {
      for (const change of changes) {
        if (change.entityType !== 'issue') continue;
        const local = idMap.toLocal('issue', change.entityId) ?? change.entityId;
        const current = list.get(local);
        if (current && typeof change.fields['title'] === 'string') {
          current.title = change.fields['title'];
          current.version = Number(change.version ?? current.version);
        }
      }
    },
  });
  const applied = engine.receive([
    {
      seq: 11,
      entityType: 'issue',
      entityId: 'cloud-1',
      op: 'update',
      fields: { title: '手机更新后的标题' },
      version: 2,
    },
  ]);
  assert.equal(applied.length, 1);
  assert.equal(applied[0]!.entityId, 'local-1');
  assert.equal(list.get('local-1')!.title, '手机更新后的标题');
  assert.equal(list.get('local-1')!.version, 2);
});
