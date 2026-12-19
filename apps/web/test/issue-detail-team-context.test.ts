import { emitWeb } from './emit-web.ts';
/**
 * TAN-11019 返修：IssueDetail 的项目/里程碑候选与写回必须带登录态和事项真实团队。
 */

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { JSDOM } from 'jsdom';

/** 整个文件只 emit 一次，避免每个用例全量编译导致 OOM。 */
let compiled: Promise<string> | null = null;
async function ensureCompiled(): Promise<string> {
  compiled ??= (async () => {
    const ts = await import('typescript');
    const outDir = mkdtempSync(join(process.cwd(), 'apps/web/.tmp-detail-team-'));
    const configPath = join(process.cwd(), 'apps/web/tsconfig.json');
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(
      configFile.config,
      ts.sys,
      join(process.cwd(), 'apps/web'),
    );
    emitWeb(parsed, outDir);
    return outDir;
  })();
  return compiled;
}

function setupDom(): JSDOM {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const g = globalThis as unknown as Record<string, unknown>;
  g['window'] = dom.window;
  g['document'] = dom.window.document;
  g['HTMLElement'] = dom.window.HTMLElement;
  g['Event'] = dom.window.Event;
  g['MouseEvent'] = dom.window.MouseEvent;
  g['localStorage'] = dom.window.localStorage;
  g['sessionStorage'] = dom.window.sessionStorage;
  g['IS_REACT_ACT_ENVIRONMENT'] = true;
  Object.defineProperty(globalThis, 'location', { value: dom.window.location, configurable: true });
  Object.defineProperty(globalThis, 'navigator', {
    value: dom.window.navigator,
    configurable: true,
  });
  return dom;
}

interface DetailState {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  state: string;
  priority: string;
  assigneeType: string | null;
  assigneeId: string | null;
  projectId: string | null;
  teamId: string;
  milestoneId: string | null;
  parentId: string | null;
  estimate: number | null;
  dueAt: string | null;
  updatedAt: string;
  version: number;
}

function makeDetail(overrides: Partial<DetailState> = {}): DetailState {
  return {
    id: 'issue-1',
    identifier: 'TAN-1',
    title: '团队归属回归',
    description: null,
    state: 'todo',
    priority: 'medium',
    assigneeType: null,
    assigneeId: null,
    projectId: 'p1',
    teamId: 'team-real',
    milestoneId: 'm1',
    parentId: null,
    estimate: null,
    dueAt: null,
    updatedAt: '2026-12-03T00:00:00.000Z',
    version: 3,
    ...overrides,
  };
}

interface Call {
  kind: 'get' | 'patch';
  path: string;
  options?: { query?: Record<string, unknown>; headers?: Record<string, string> };
  body?: Record<string, unknown>;
}

function recordingClient(initial: DetailState) {
  let current = { ...initial };
  const calls: Call[] = [];
  const client = {
    async request(path: string, options: { method?: string } = {}) {
      if (options.method === 'PATCH') return client.patch(path, {}, options);
      return client.get(path, options);
    },
    async get(path: string, options?: Call['options']) {
      calls.push({ kind: 'get', path, options });
      if (path === '/api/issues/issue-1') return { ...current };
      if (path === '/api/projects') {
        return [
          { id: 'p1', name: '项目一' },
          { id: 'p2', name: '项目二' },
        ];
      }
      if (path === '/api/projects/p1') {
        return {
          milestones: [
            { id: 'm1', name: '里程碑一' },
            { id: 'm2', name: '里程碑二' },
          ],
        };
      }
      if (path === '/api/projects/p2') {
        return { milestones: [{ id: 'm3', name: '里程碑三' }] };
      }
      return { items: [] };
    },
    async patch(path: string, body?: unknown, options?: Call['options']) {
      calls.push({ kind: 'patch', path, options, body: body as Record<string, unknown> });
      current = {
        ...current,
        ...(body as Partial<DetailState>),
        version: (current.version ?? 1) + 1,
      };
      return { ...current };
    },
    async post() {
      return undefined;
    },
    async delete() {
      return undefined;
    },
  };
  return { client, calls, current: () => current };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 40));

test('登录客户端：Bearer 来自共享会话，团队头随候选查询透传', async () => {
  const dom = setupDom();
  dom.window.localStorage.setItem('daex.accessToken', 'session-token');
  const outDir = await ensureCompiled();
  const { createIssueDetailClient } = await import(
    pathToFileURL(join(outDir, 'features/issues/IssueDetail.js')).href
  );

  const originalFetch = globalThis.fetch;
  const seen: Array<{ url: string; headers: Headers }> = [];
  globalThis.fetch = async (input, init) => {
    seen.push({ url: String(input), headers: new Headers(init?.headers) });
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const client = createIssueDetailClient();
    await client.get('/api/projects', {
      query: { teamId: 'team-real' },
      headers: { 'x-daex-team': 'team-real' },
    });
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.headers.get('authorization'), 'Bearer session-token');
  assert.equal(seen[0]?.headers.get('x-daex-team'), 'team-real');
  assert.match(seen[0]?.url ?? '', /teamId=team-real/);
});

test('两个入口共用详情：登录后带事项团队，退出后仍可读取本机归属', async () => {
  const dom = setupDom();
  dom.window.localStorage.setItem('daex.accessToken', 'session-token');
  const outDir = await ensureCompiled();
  const { act, createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { IssueDetail } = await import(
    pathToFileURL(join(outDir, 'features/issues/IssueDetail.js')).href
  );
  const originalFetch = globalThis.fetch;
  const json = (body: unknown): Response =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes('/subscription')) return json({ subscribed: false });
    if (url.includes('/comments')) return json({ items: [] });
    if (url.includes('/agents')) return json({ items: [] });
    return json({ items: [] });
  };

  const container = document.getElementById('root')!;
  const root = createRoot(container);
  const detail = makeDetail();
  const { client, calls, current } = recordingClient(detail);
  const issue = {
    id: detail.id,
    identifier: detail.identifier,
    title: detail.title,
    state: detail.state,
    priority: 'medium' as const,
    labelIds: [],
    assignee: null,
    teamId: detail.teamId,
    projectId: detail.projectId,
    milestoneId: detail.milestoneId,
    updatedAt: detail.updatedAt,
    createdAt: detail.updatedAt,
    version: detail.version,
  };

  try {
    await act(async () => {
      root.render(
        createElement(IssueDetail, {
          issue,
          api: client,
          onClose: () => {},
        }),
      );
      await tick();
    });

    const projectCall = calls.find((call) => call.path === '/api/projects');
    assert.equal(projectCall?.options?.query?.['teamId'], 'team-real');
    assert.equal(projectCall?.options?.headers?.['x-daex-team'], 'team-real');
    const firstMilestoneCall = calls.find((call) => call.path === '/api/projects/p1');
    assert.equal(firstMilestoneCall?.options?.headers?.['x-daex-team'], 'team-real');

    const milestoneSelect = () =>
      container.querySelector('select[aria-label="里程碑"]') as HTMLSelectElement;
    const projectSelect = () =>
      container.querySelector('select[aria-label="项目"]') as HTMLSelectElement;

    await act(async () => {
      milestoneSelect().value = 'm2';
      milestoneSelect().dispatchEvent(new Event('change', { bubbles: true }));
      await tick();
    });
    assert.equal(current().milestoneId, 'm2');

    await act(async () => {
      projectSelect().value = 'p2';
      projectSelect().dispatchEvent(new Event('change', { bubbles: true }));
      await tick();
    });
    assert.equal(current().projectId, 'p2');
    assert.equal(current().milestoneId, null, '换项目必须清空旧里程碑');
    assert.equal(
      calls.find((call) => call.path === '/api/projects/p2')?.options?.headers?.['x-daex-team'],
      'team-real',
    );

    await act(async () => {
      milestoneSelect().value = 'm3';
      milestoneSelect().dispatchEvent(new Event('change', { bubbles: true }));
      await tick();
    });
    assert.equal(current().milestoneId, 'm3');

    await act(async () => {
      milestoneSelect().value = '';
      milestoneSelect().dispatchEvent(new Event('change', { bubbles: true }));
      await tick();
    });
    assert.equal(current().milestoneId, null, '解除里程碑应写 null');

    const patches = calls.filter((call) => call.kind === 'patch');
    assert.ok(patches.length >= 4, '应覆盖移动、换项目、解除');
    for (const patch of patches) {
      assert.equal(patch.options?.headers?.['x-daex-team'], 'team-real');
      assert.equal(patch.path, '/api/issues/issue-1');
    }
    assert.ok(
      patches.some((patch) => patch.body?.['milestoneId'] === 'm2'),
      '里程碑移动要写入 PATCH',
    );
    assert.ok(
      patches.some((patch) => patch.body?.['milestoneId'] === null),
      '解除里程碑要写入 PATCH null',
    );

    // 本机退出登录后重新打开详情，仍沿用本机静态令牌权限。
    await act(async () => root.unmount());
    dom.window.localStorage.removeItem('daex.accessToken');
    const beforeRefresh = calls.length;
    const refreshedRoot = createRoot(container);
    await act(async () => {
      refreshedRoot.render(
        createElement(IssueDetail, {
          issue: { ...issue, ...current() },
          api: client,
          onClose: () => {},
        }),
      );
      await tick();
    });
    assert.equal(container.querySelector('select[aria-label="项目"]')?.value, 'p2');
    assert.equal(container.querySelector('select[aria-label="里程碑"]')?.value, '');
    assert.ok(calls.slice(beforeRefresh).some(call => call.path === '/api/projects/p2'));
    assert.ok(calls.slice(beforeRefresh).every(call => !call.options?.headers?.['x-daex-team']));
    await act(async () => refreshedRoot.unmount());
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('登录态事项列表按当前团队带团队头，静态令牌单租户不带', async () => {
  const dom = setupDom();
  dom.window.localStorage.setItem('daex.accessToken', 'session-token');
  dom.window.localStorage.setItem('daex.currentTeamId', 'team-real');
  const outDir = await ensureCompiled();
  const { ApiIssueSource } = await import(
    pathToFileURL(join(outDir, 'features/issues/data.js')).href
  );
  const seen: Array<{ path: string; options?: { headers?: Record<string, string> } }> = [];
  const client = {
    async get(path: string, options?: { headers?: Record<string, string> }) {
      seen.push({ path, options });
      return { items: [] };
    },
  };
  await new ApiIssueSource(client as never).load();
  assert.equal(seen[0]?.options?.headers?.['x-daex-team'], 'team-real');
  dom.window.localStorage.removeItem('daex.accessToken');
  seen.length = 0;
  await new ApiIssueSource(client as never).load();
  assert.equal(seen[0]?.options?.headers, undefined);
});
