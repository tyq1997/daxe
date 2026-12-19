import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { mountSyncSettings } from '../src/features/settings/sync/index.ts';
import type { AutoSyncApi, AutoSyncConflict, AutoSyncStatus } from '../src/lib/sync/auto-sync.ts';

async function waitFor<T>(read: () => T | null, timeoutMs = 3000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = read();
    if (value !== null && value !== undefined) return value;
    if (Date.now() - started > timeoutMs) throw new Error('等待超时');
    await new Promise((done) => setTimeout(done, 10));
  }
}

function status(overrides: Partial<AutoSyncStatus> = {}): AutoSyncStatus {
  return {
    enabled: true,
    running: false,
    state: 'idle',
    synced: 912,
    pending: 0,
    pulled: 34,
    conflicts: 0,
    lastSyncAt: '2026-12-17T06:00:00.000Z',
    lastPullAt: '2026-12-17T06:00:00.000Z',
    lastPushAt: '2026-12-17T06:00:00.000Z',
    lastError: null,
    reauthRequired: false,
    retryCount: 0,
    nextRetryAt: null,
    cursor: 77,
    clientId: 'desktop-test',
    teams: [
      {
        localTeamId: 'team-local',
        cloudTeamId: 'team-cloud',
        name: 'Daex',
        key: 'DCL',
        pullCursor: 34,
      },
    ],
    ...overrides,
  };
}

function fakeApi(initial: AutoSyncStatus): AutoSyncApi & {
  statusCalls: number;
  resolved: Array<{ id: string; choice: 'local' | 'cloud' }>;
  setStatus(next: AutoSyncStatus): void;
  setConflicts(next: AutoSyncConflict[]): void;
} {
  let current = initial;
  let conflicts: AutoSyncConflict[] = [];
  const resolved: Array<{ id: string; choice: 'local' | 'cloud' }> = [];
  return {
    statusCalls: 0,
    resolved,
    async status() {
      this.statusCalls += 1;
      return current;
    },
    async syncNow() {
      current = { ...current, state: 'syncing', running: true };
      return current;
    },
    async retry() {
      return current;
    },
    async conflicts() {
      return conflicts;
    },
    async resolve(id, choice) {
      resolved.push({ id, choice });
      const conflict = conflicts.find((item) => item.id === id) ?? null;
      conflicts = conflicts.filter((item) => item.id !== id);
      return conflict;
    },
    setStatus(next) {
      current = next;
    },
    setConflicts(next) {
      conflicts = next;
    },
  };
}

function installDom(t: { after(fn: () => void): void }): JSDOM {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' });
  const { window } = dom;
  const globals = {
    window,
    document: window.document,
    location: window.location,
    localStorage: window.localStorage,
  };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  return dom;
}

test('TAN-11178：同步设置页展示后台自动状态，不再出现首次导入/确认导入', async (t) => {
  const dom = installDom(t);
  const root = dom.window.document.querySelector<HTMLElement>('#root')!;
  const api = fakeApi(status());
  const mounted = mountSyncSettings(root, {
    api,
    pollMs: 20,
    now: () => Date.parse('2026-12-17T06:00:10.000Z'),
  });
  t.after(() => mounted.unmount());

  await waitFor(() => root.querySelector('[data-testid="sync-status"]'));
  assert.match(root.textContent ?? '', /自动同步中/);
  assert.equal(root.querySelector('[data-testid="sync-synced"]')?.textContent, '912');
  assert.equal(root.querySelector('[data-testid="sync-pending"]')?.textContent, '0');
  assert.match(root.querySelector('[data-testid="sync-last-sync"]')?.textContent ?? '', /10 秒前/);
  assert.match(root.querySelector('[data-testid="sync-teams"]')?.textContent ?? '', /Daex/);
  assert.equal(root.querySelector('[data-testid="sync-preview"]'), null, '不得再要求预览首次导入');
  assert.equal(root.querySelector('[data-testid="sync-confirm"]'), null, '不得再要求确认导入');
  assert.equal(root.querySelector('[data-testid="sync-conflicts"]'), null);
  assert.equal(dom.window.localStorage.getItem('daex.token'), null, '不得使用 daex.token 直连云端');

  // 后台轮询会在没有用户操作时更新状态（例如进入同步中/待重登）。
  api.setStatus(status({ state: 'reauth', reauthRequired: true, lastError: '登录已失效' }));
  await waitFor(() => root.querySelector('[data-testid="sync-reauth"]'));
  assert.match(root.textContent ?? '', /需重新登录/);
  assert.ok(api.statusCalls >= 2, '状态面板必须持续轮询后台状态');
});

test('TAN-11178：仅在冲突出现时展示裁决入口，选择保留本地/采用云端都会调用后台', async (t) => {
  const dom = installDom(t);
  const root = dom.window.document.querySelector<HTMLElement>('#root')!;
  const api = fakeApi(status({ conflicts: 1, state: 'conflict' }));
  const conflict: AutoSyncConflict = {
    id: 'conflict-1',
    teamId: 'team-local',
    entityType: 'issue',
    entityId: 'issue-0001',
    cloudEntityId: 'cloud-1',
    field: 'state',
    localValue: 'in_progress',
    remoteValue: 'done',
    remoteVersion: 2,
    localSeq: 120,
    remoteSeq: 130,
    status: 'open',
    reason: '本地待推送变更与云端更新撞在同一字段',
    createdAt: '2026-12-17T06:00:00.000Z',
    resolvedAt: null,
  };
  api.setConflicts([conflict]);
  const mounted = mountSyncSettings(root, { api, pollMs: 20 });
  t.after(() => mounted.unmount());

  const row = await waitFor(() => root.querySelector('[data-testid="sync-conflict-row"]'));
  assert.match(row.textContent ?? '', /in_progress/);
  assert.match(row.textContent ?? '', /done/);
  const keepLocal = row.querySelector<HTMLButtonElement>('[data-conflict-local]')!;
  keepLocal.click();
  await waitFor(() => (api.resolved.length === 1 ? true : null));
  assert.deepEqual(api.resolved[0], { id: 'conflict-1', choice: 'local' });
  await waitFor(() => root.querySelector('[data-testid="sync-no-conflicts"]'));

  api.setConflicts([conflict]);
  api.setStatus(status({ conflicts: 1, state: 'conflict' }));
  await waitFor(() => root.querySelector('[data-testid="sync-conflict-row"]'));
  root.querySelector<HTMLButtonElement>('[data-conflict-remote]')!.click();
  await waitFor(() => (api.resolved.length === 2 ? true : null));
  assert.deepEqual(api.resolved[1], { id: 'conflict-1', choice: 'cloud' });
});
