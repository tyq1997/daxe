import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import ts from 'typescript';
import type { act as actFn } from 'react';
import { emitWeb } from './emit-web.ts';

/**
 * TAN-11217 DOM / 交互回归：
 * - 智能体卡片「账号池」按钮位置、数量、状态圆点、抽屉；
 * - 账户用量页 KPI、冷却倒计时、403 熔断告警、时间线；
 * - 接力链排序 / 保存、手动重置冷却与解除熔断、启停；
 * - api_key 密码框提交到加密保险库且不回显明文。
 */

const NOW = Date.parse('2026-12-20T08:00:00.000Z');
const COOLDOWN_UNTIL = '2026-12-20T10:30:00.000Z';

const outDir = mkdtempSync(join(process.cwd(), 'apps/web/.tmp-tan11217-'));
const configPath = join(process.cwd(), 'apps/web/tsconfig.json');
const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
const parsed = ts.parseJsonConfigFileContent(
  configFile.config,
  ts.sys,
  join(process.cwd(), 'apps/web'),
);
emitWeb(parsed, outDir);
test.after(() => {
  try {
    rmSync(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* ignore */
  }
});

function makeProfile(overrides: Record<string, unknown> & { id: string }) {
  return {
    teamId: 'team-1',
    agentId: 'agent-1',
    provider: 'codex',
    label: overrides.id,
    profileDir: `accounts/codex/${overrides.id}`,
    sessionShareMode: 'shared',
    billingType: 'subscription',
    priority: 100,
    enabled: true,
    state: 'healthy',
    cooldownUntil: null,
    lastFaultCode: null,
    lastErrorSummary: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function relayRow(
  id: number,
  createdAt: string,
  payload: Record<string, unknown>,
  issueIdentifier = 'TAN-1',
) {
  return {
    id,
    teamId: 'team-1',
    patrolId: null,
    issueId: issueIdentifier ? `issue-${issueIdentifier}` : null,
    issueIdentifier,
    action: '账号接力',
    detail: JSON.stringify(payload),
    createdAt,
  };
}

type FetchRecord = { method: string; path: string; query: URLSearchParams; body: unknown };

function installFetch(
  handler: (url: URL, method: string, body: unknown) => unknown | { __status?: number; body?: unknown },
): FetchRecord[] {
  const calls: FetchRecord[] = [];
  (globalThis as unknown as Record<string, unknown>)['fetch'] = async (
    input: string | URL | Request,
    init: RequestInit = {},
  ) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw, 'http://localhost');
    const method = (init.method ?? 'GET').toUpperCase();
    let body: unknown = undefined;
    if (typeof init.body === 'string' && init.body) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    calls.push({ method, path: url.pathname, query: url.searchParams, body });
    const result = (await handler(url, method, body)) as
      | { __status?: number; body?: unknown }
      | unknown;
    let status = 200;
    let payload: unknown = result;
    if (result && typeof result === 'object' && '__status' in result) {
      status = (result as { __status?: number }).__status ?? 200;
      payload = (result as { body?: unknown }).body;
    }
    if (status === 204) return new Response(null, { status: 204 });
    return new Response(payload === undefined ? null : JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  };
  return calls;
}

interface Mounted {
  dom: JSDOM;
  container: HTMLElement;
  root: { unmount(): void };
  act: typeof actFn;
  flush(ms?: number): Promise<void>;
}

async function mountReactComponent(
  t: TestContext,
  moduleFile: string,
  exportName: string,
  props: Record<string, unknown> = {},
  hash = '#/account-usage',
): Promise<Mounted> {
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { url: 'http://localhost/' + hash, pretendToBeVisual: true },
  );
  const w = dom.window;
  const g = globalThis as unknown as Record<string, unknown>;
  g['window'] = w;
  g['document'] = w.document;
  Object.defineProperty(globalThis, 'navigator', { value: w.navigator, configurable: true });
  g['HTMLElement'] = w.HTMLElement;
  g['HTMLInputElement'] = w.HTMLInputElement;
  g['HTMLSelectElement'] = w.HTMLSelectElement;
  g['Node'] = w.Node;
  g['Event'] = w.Event;
  g['MouseEvent'] = w.MouseEvent;
  g['KeyboardEvent'] = w.KeyboardEvent;
  g['localStorage'] = w.localStorage;
  g['location'] = w.location;
  g['history'] = w.history;
  g['IS_REACT_ACT_ENVIRONMENT'] = true;
  g['EventSource'] = undefined;
  w.localStorage.setItem('daex.currentTeamId', 'team-1');
  w.localStorage.setItem('daex.skipAuth', '1');

  const mod = (await import(pathToFileURL(join(outDir, moduleFile)).href)) as Record<
    string,
    unknown
  >;
  const Component = mod[exportName] as (props: Record<string, unknown>) => unknown;
  assert.ok(Component, `未找到导出组件 ${exportName}`);
  const { createElement, act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const container = w.document.getElementById('root')!;
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(Component as never, props));
  });
  const flush = async (ms = 40): Promise<void> => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
    });
  };
  await flush(70);
  t.after(() => {
    try {
      act(() => root.unmount());
    } catch {
      /* ignore */
    }
    dom.window.close();
  });
  return { dom, container, root, act, flush };
}

function setFieldValue(dom: JSDOM, element: HTMLInputElement | HTMLSelectElement, value: string) {
  const ctor =
    element instanceof dom.window.HTMLSelectElement
      ? dom.window.HTMLSelectElement
      : dom.window.HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(ctor.prototype, 'value')!.set!;
  setter.call(element, value);
  element.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  element.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
}

function setupUsageState() {
  const state = {
    profiles: [
      makeProfile({ id: 'p1', label: 'Codex-主号', priority: 10 }),
      makeProfile({
        id: 'p2',
        label: 'Codex-备用',
        priority: 20,
        state: 'cooling',
        cooldownUntil: COOLDOWN_UNTIL,
        lastFaultCode: 'quota-exhausted',
        lastErrorSummary: 'usage limit reached (redacted)',
      }),
      makeProfile({
        id: 'p3',
        agentId: 'agent-2',
        provider: 'antigravity',
        label: 'Antigravity-主号',
        priority: 30,
        state: 'circuit_open',
        lastFaultCode: 'risk-blocked',
        lastErrorSummary: 'HTTP 403 risk control',
      }),
      makeProfile({
        id: 'p4',
        agentId: 'agent-2',
        provider: 'antigravity',
        billingType: 'subscription',
        label: 'Antigravity-副号',
        priority: 40,
      }),
    ] as Array<Record<string, unknown> & { id: string }>,
    policies: [
      {
        id: 'pol-1',
        teamId: 'team-1',
        projectId: null,
        orderingStrategy: 'cross-tool-first',
        candidates: ['p1', 'p2', 'p3'],
        maxConcurrentPerVendor: 1,
        allowedErrorCodes: ['quota-exhausted', 'rate-limited'],
        maxRelaysPerTask: 3,
        enabled: true,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-20T01:00:00.000Z',
      },
    ] as Array<Record<string, unknown> & { id: string; updatedAt: string }>,
    agents: [
      { id: 'agent-1', name: 'Codex 主智能体', adapterType: 'codex', teamId: 'team-1' },
      { id: 'agent-2', name: 'Antigravity 主智能体', adapterType: 'antigravity', teamId: 'team-1' },
    ],
    secrets: [] as Array<Record<string, unknown>>,
    keys: 0,
    events: [
      relayRow(11, '2026-12-20T05:12:00.000Z', {
        sourceProfileId: 'p1',
        sourceProfileLabel: 'Codex-主号',
        sourceProvider: 'codex',
        targetProfileId: 'p3',
        targetProfileLabel: 'Antigravity-主号',
        targetProvider: 'antigravity',
        faultCode: 'quota-exhausted',
        mode: 'cross-tool-handoff',
        result: 'succeeded',
      }),
      relayRow(12, '2026-12-20T06:00:00.000Z', {
        sourceProfileLabel: 'Antigravity-主号',
        sourceProvider: 'antigravity',
        targetProfileLabel: null,
        faultCode: 'rate-limited',
        mode: 'native-resume',
        result: 'exhausted',
        earliestResetAt: COOLDOWN_UNTIL,
      }),
    ] as Array<Record<string, unknown>>,
  };
  return state;
}

function usageHandler(state: ReturnType<typeof setupUsageState>, calls: FetchRecord[]) {
  return (url: URL, method: string, body: unknown): unknown => {
    const path = url.pathname;
    const badge = (typeof body === 'object' && body ? (body as Record<string, unknown>) : {}) as Record<
      string,
      unknown
    >;
    if (path === '/api/account-profiles/usage') {
      return { items: Object.fromEntries(state.profiles.map((profile) => [profile.id, { loggedIn: true }])) };
    }
    if (path === '/api/account-profiles' && method === 'GET') {
      return { items: state.profiles };
    }
    if (path === '/api/account-profiles' && method === 'POST') {
      const id = `created-${state.profiles.length + 1}`;
      state.profiles.push(
        makeProfile({
          ...(badge as Record<string, unknown>),
          id,
          state: 'healthy',
          sessionShareMode: String(badge['sessionShareMode'] ?? 'shared'),
          billingType: String(badge['billingType'] ?? 'subscription'),
          provider: String(badge['provider'] ?? 'codex'),
          label: String(badge['label'] ?? id),
          profileDir: String(badge['profileDir'] ?? `accounts/new/${id}`),
          priority: Number(badge['priority'] ?? 100),
          agentId: String(badge['agentId'] ?? 'agent-1'),
          teamId: String(badge['teamId'] ?? 'team-1'),
        }),
      );
      return { __status: 201, body: state.profiles.at(-1) };
    }
    const profileMatch = /^\/api\/account-profiles\/([^/]+)(?:\/(enable|disable|reset))?$/.exec(path);
    if (profileMatch) {
      const id = decodeURIComponent(profileMatch[1]!);
      const action = profileMatch[2];
      const profile = state.profiles.find((item) => item.id === id);
      assert.ok(profile, `未知 profile ${id}`);
      if (method === 'PATCH') {
        Object.assign(profile, badge);
        return profile;
      }
      if (method === 'DELETE') return { ok: true, id };
      if (method === 'POST' && action === 'enable') {
        profile['enabled'] = true;
        return profile;
      }
      if (method === 'POST' && action === 'disable') {
        profile['enabled'] = false;
        return profile;
      }
      if (method === 'POST' && action === 'reset') {
        profile['state'] = 'healthy';
        profile['cooldownUntil'] = null;
        profile['lastFaultCode'] = null;
        profile['lastErrorSummary'] = null;
        return profile;
      }
    }
    if (path === '/api/relay-policies' && method === 'GET') return { items: state.policies };
    if (path === '/api/relay-policies' && method === 'POST') {
      const created = {
        ...badge,
        id: 'pol-new',
        teamId: badge['teamId'] ?? 'team-1',
        projectId: null,
        createdAt: '2026-12-20T08:00:00.000Z',
        updatedAt: '2026-12-20T08:00:00.000Z',
      };
      state.policies.push(created as never);
      return { __status: 201, body: created };
    }
    const policyMatch = /^\/api\/relay-policies\/([^/]+)$/.exec(path);
    if (policyMatch && method === 'PATCH') {
      const policy = state.policies.find((item) => item.id === decodeURIComponent(policyMatch[1]!));
      assert.ok(policy, `未知 policy ${policyMatch[1]}`);
      Object.assign(policy, badge, { updatedAt: '2026-12-20T08:05:00.000Z' });
      return policy;
    }
    if (path === '/api/agents' && method === 'GET') return { items: state.agents };
    if (path === '/api/keys' && method === 'GET') return state.secrets;
    if (path === '/api/keys' && method === 'POST') {
      state.keys += 1;
      const secret = String(badge['secret'] ?? '');
      const view = {
        id: `key-${state.keys}`,
        provider: badge['provider'],
        label: badge['label'],
        masked: `sk-…${secret.slice(-4)}`,
        last4: secret.slice(-4),
      };
      state.secrets.push(view);
      return { __status: 201, body: view };
    }
    const keyMatch = /^\/api\/keys\/([^/]+)$/.exec(path);
    if (keyMatch && method === 'PATCH') {
      const view = state.secrets.find((item) => item.id === decodeURIComponent(keyMatch[1]!));
      assert.ok(view, `未知 key ${keyMatch[1]}`);
      const secret = String(badge['secret'] ?? '');
      view['masked'] = `sk-…${secret.slice(-4)}`;
      return view;
    }
    if (keyMatch && method === 'DELETE') return { __status: 204 };
    if (path === '/api/account-relay-events' && method === 'GET') return { items: state.events };
    void calls;
    return {};
  };
}

async function mountUsagePage(t: TestContext) {
  const state = setupUsageState();
  const calls = installFetch(usageHandler(state, []));
  const mounted = await mountReactComponent(
    t,
    'features/accounts/AccountUsagePage.js',
    'AccountUsagePage',
    { now: NOW },
  );
  return { state, calls, ...mounted };
}

test('TAN-11217 账户用量页：KPI / 冷却倒计时 / 403 熔断告警 / 事件时间线', async (t) => {
  const { container } = await mountUsagePage(t);
  assert.ok(container.querySelector('[data-testid="account-usage-page"]'));

  const healthy = container.querySelector('[data-testid="acc-kpi-healthy"]')!;
  assert.match(healthy.textContent ?? '', /2\s*\/\s*4/, '健康可用账号应为 健康数/总启用数');
  const cooling = container.querySelector('[data-testid="acc-kpi-cooling"]')!;
  assert.match(cooling.textContent ?? '', /1/);
  assert.match(cooling.textContent ?? '', /最早恢复 2h 30m/, '最早恢复倒计时应可见');

  const circuit = container.querySelector('[data-testid="acc-kpi-circuit"]')!;
  assert.ok(circuit.classList.contains('is-danger'), '熔断 KPI 应有红色高亮边框');
  assert.equal(circuit.getAttribute('role'), 'alert');
  const alert = container.querySelector('[data-testid="acc-circuit-alert"]')!;
  assert.ok(alert);
  assert.match(alert.textContent ?? '', /403\/401 风控熔断告警/);
  assert.match(alert.textContent ?? '', /Antigravity-主号/);

  const rows = container.querySelectorAll('[data-testid="acc-account-row"]');
  assert.equal(rows.length, 4);
  assert.equal(
    container.querySelector('tr[data-profile-id="p2"] [data-testid="account-profile-status"]')?.textContent,
    '冷却中 · 剩余 2h 30m',
  );
  const openRow = container.querySelector('tr[data-profile-id="p3"]')!;
  assert.equal(openRow.getAttribute('data-state'), 'circuit_open');
  assert.match(openRow.textContent ?? '', /已熔断/);
  assert.match(openRow.textContent ?? '', /解除熔断/);
  assert.match(openRow.textContent ?? '', /HTTP 403 risk control/);

  // 时间线：倒序、可点击事项编号、模式/故障码/结果、耗尽后的最早恢复时间倒计时
  const events = container.querySelectorAll('[data-testid="acc-event"]');
  assert.equal(events.length, 2);
  assert.match(events[0]!.textContent ?? '', /全部候选耗尽/);
  assert.match(
    events[0]!.querySelector('[data-testid="acc-event-reset"]')?.textContent ?? '',
    /预计最早恢复时间：.*剩余 2h 30m/,
  );
  assert.match(events[1]!.textContent ?? '', /跨工具 Handoff/);
  assert.match(events[1]!.textContent ?? '', /quota-exhausted/);
  assert.equal(
    events[1]!.querySelector<HTMLAnchorElement>('.acc-event__issue')?.getAttribute('href'),
    '#/issues?issue=TAN-1',
  );
  assert.match(container.querySelector('[data-testid="acc-kpi-relays"]')?.textContent ?? '', /跨工具 1 · 同工具 1/);
});

test('TAN-11217 账户用量页：接力链排序（上移/下移/启停）+ 保存策略并 toast', async (t) => {
  const { container, calls, flush, dom, act } = await mountUsagePage(t);
  const chain = container.querySelector('[data-testid="acc-relay-chain"]')!;
  const enabledIds = () =>
    [...chain.querySelectorAll('[data-testid="acc-chain-node"][data-enabled="true"]')].map(
      (node) => node.getAttribute('data-profile-id'),
    );
  assert.deepEqual(enabledIds(), ['p1', 'p2', 'p3']);
  assert.equal(
    chain.querySelector('.acc-seg button[data-strategy="cross-tool-first"]')?.getAttribute('aria-pressed'),
    'true',
  );

  await act(async () => {
    chain.querySelector<HTMLButtonElement>('button[data-strategy="same-tool-first"]')!.click();
  });
  assert.equal(
    chain.querySelector('.acc-seg button[data-strategy="same-tool-first"]')?.getAttribute('aria-pressed'),
    'true',
  );
  assert.match(container.querySelector('[data-testid="acc-strategy-hint"]')?.textContent ?? '', /先同厂商换号/);

  await act(async () => {
    chain.querySelector<HTMLButtonElement>('button[aria-label="下移 Codex-主号"]')!.click();
  });
  assert.deepEqual(enabledIds(), ['p2', 'p1', 'p3'], '下移后节点顺序应变化');

  await act(async () => {
    chain
      .querySelector<HTMLInputElement>('input[aria-label="纳入接力链 Antigravity-主号"]')!
      .click();
  });
  assert.deepEqual(enabledIds(), ['p2', 'p1'], '关闭节点开关后应从候选移除');

  const maxRelays = container.querySelector<HTMLInputElement>(
    'input[aria-label="单任务最大接力次数"]',
  )!;
  await act(async () => {
    setFieldValue(dom, maxRelays, '5');
  });
  assert.equal(maxRelays.value, '5');

  assert.equal(
    container.querySelector<HTMLInputElement>('input[aria-label="同厂商订阅最大并发"]')?.disabled,
    true,
    '同厂商订阅最大并发应锁定为 1',
  );
  assert.match(
    container.querySelector('[data-testid="acc-circuit-guard"]')?.textContent ?? '',
    /403\/401 自动熔断保护/,
  );

  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-testid="acc-save-policy"]')!.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  await flush(60);

  const patch = calls.find(
    (call) => call.method === 'PATCH' && call.path === '/api/relay-policies/pol-1',
  );
  assert.ok(patch, '应调用后端策略更新 API PATCH /api/relay-policies/:id');
  assert.deepEqual(patch!.body, {
    orderingStrategy: 'same-tool-first',
    candidates: ['p2', 'p1'],
    maxConcurrentPerVendor: 1,
    allowedErrorCodes: ['quota-exhausted', 'rate-limited'],
    maxRelaysPerTask: 5,
    enabled: true,
  });
  assert.match(container.querySelector('[data-testid="accounts-notice"]')?.textContent ?? '', /接力策略已保存/);
  assert.match(
    dom.window.document.getElementById('daex-toast')?.textContent ?? '',
    /接力策略已保存/,
    '保存后应弹出 toast',
  );
  assert.deepEqual(enabledIds(), ['p2', 'p1']);
});

test('TAN-11217 账户用量页：手动重置冷却 / 解除 403 熔断 / 启停实时生效', async (t) => {
  const { container, calls, flush, act } = await mountUsagePage(t);
  assert.ok(container.querySelector('[data-testid="acc-circuit-alert"]'));

  const coolingReset = [...container.querySelectorAll<HTMLButtonElement>('tr[data-profile-id="p2"] button')].find(
    (button) => button.textContent === '重置冷却',
  );
  assert.ok(coolingReset);
  await act(async () => {
    coolingReset!.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  await flush(60);
  assert.ok(
    calls.some((call) => call.method === 'POST' && call.path === '/api/account-profiles/p2/reset'),
  );
  const coolingRow = container.querySelector('tr[data-profile-id="p2"]')!;
  assert.equal(coolingRow.getAttribute('data-state'), 'healthy');
  assert.match(coolingRow.textContent ?? '', /健康/);
  assert.equal(
    [...coolingRow.querySelectorAll('button')].some((button) => button.textContent === '重置冷却'),
    false,
  );
  assert.match(container.querySelector('[data-testid="accounts-notice"]')?.textContent ?? '', /已重置 Codex-备用 的冷却/);

  const openReset = [...container.querySelectorAll<HTMLButtonElement>('tr[data-profile-id="p3"] button')].find(
    (button) => button.textContent === '解除熔断',
  );
  assert.ok(openReset);
  await act(async () => {
    openReset!.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  await flush(60);
  assert.ok(
    calls.some((call) => call.method === 'POST' && call.path === '/api/account-profiles/p3/reset'),
  );
  assert.equal(container.querySelector('tr[data-profile-id="p3"]')?.getAttribute('data-state'), 'healthy');
  assert.equal(container.querySelector('[data-testid="acc-circuit-alert"]'), null, '解除全部熔断后告警消失');
  assert.equal(
    container.querySelector('[data-testid="acc-kpi-circuit"]')?.classList.contains('is-danger'),
    false,
  );
  assert.match(container.querySelector('[data-testid="accounts-notice"]')?.textContent ?? '', /已解除 Antigravity-主号 的熔断/);

  // 启停开关：通过行内 switch 调用 disable 接口并回显停用
  const toggle = container.querySelector<HTMLInputElement>('tr[data-profile-id="p1"] input[role="switch"]')!;
  await act(async () => {
    toggle.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  await flush(60);
  assert.ok(
    calls.some((call) => call.method === 'POST' && call.path === '/api/account-profiles/p1/disable'),
  );
  assert.equal(container.querySelector('tr[data-profile-id="p1"]')?.getAttribute('data-enabled'), 'false');
});

test('TAN-11217 智能体卡片：账号池按钮位于一键修复左侧，点击打开抽屉并展示 Profile 数量', async (t) => {
  const agent = {
    id: 'a1',
    name: 'Codex 主智能体',
    description: null,
    presetKey: 'codex',
    adapterType: 'codex',
    command: 'codex',
    args: [],
    env: {},
    cwd: null,
    teamId: 'team-1',
    teamIds: ['team-1'],
    deviceId: null,
    scope: 'local',
    enabled: true,
    installedVersion: '1.0.0',
    models: [],
    health: 'connected',
    healthDetail: null,
    lastHeartbeatAt: null,
    maxConcurrentRuns: null,
    modelRef: null,
    autoProcessMode: 'off',
    autoProcessLabels: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    version: 1,
  };
  const pool = [
    makeProfile({
      id: 'cool-1',
      agentId: 'a1',
      label: 'Codex-冷却号',
      state: 'cooling',
      cooldownUntil: COOLDOWN_UNTIL,
      lastFaultCode: 'quota-exhausted',
      lastErrorSummary: 'usage limit reached',
      profileDir: 'accounts/codex/cool-1',
    }),
    makeProfile({
      id: 'open-1',
      agentId: 'a1',
      label: 'Codex-熔断号',
      state: 'circuit_open',
      lastFaultCode: 'risk-blocked',
      lastErrorSummary: 'HTTP 403 risk control',
      profileDir: 'accounts/codex/open-1',
      priority: 20,
    }),
  ] as Array<Record<string, unknown> & { id: string }>;
  const state = {
    agents: [agent],
    profiles: pool,
    secrets: [] as Array<Record<string, unknown>>,
    keys: 0,
  };
  const calls = installFetch((url, method, body) => {
    const path = url.pathname;
    const data = (typeof body === 'object' && body ? body : {}) as Record<string, unknown>;
    if (path === '/api/agents' && method === 'GET') return { items: state.agents };
    if (path === '/api/agents/presets') return { items: [] };
    if (path === '/api/agents/status') return { items: [], counts: {} };
    if (path === '/api/teams') return { items: [{ id: 'team-1', name: 'Team One', key: 'T1' }] };
    if (path === '/api/labels') return { items: [] };
    if (path === '/api/agent-memory/status') {
      return { configured: false, workspace: '', injectContext: false };
    }
    if (path === '/api/account-profiles' && method === 'GET') {
      const agentId = url.searchParams.get('agentId');
      return { items: agentId ? state.profiles.filter((p) => p['agentId'] === agentId) : state.profiles };
    }
    if (path === '/api/account-profiles' && method === 'POST') {
      const id = `new-${state.profiles.length + 1}`;
      const created = makeProfile({
        ...(data as Record<string, unknown>),
        id,
        state: 'healthy',
        sessionShareMode: String(data['sessionShareMode'] ?? 'shared'),
        billingType: String(data['billingType'] ?? 'subscription'),
        provider: String(data['provider'] ?? 'codex'),
        label: String(data['label'] ?? id),
        profileDir: String(data['profileDir'] ?? `accounts/codex/${id}`),
        priority: Number(data['priority'] ?? 100),
        agentId: String(data['agentId'] ?? 'a1'),
        teamId: String(data['teamId'] ?? 'team-1'),
      });
      state.profiles.push(created);
      return { __status: 201, body: created };
    }
    const profileMatch = /^\/api\/account-profiles\/([^/]+)(?:\/(enable|disable|reset))?$/.exec(path);
    if (profileMatch) {
      const id = decodeURIComponent(profileMatch[1]!);
      const action = profileMatch[2];
      const profile = state.profiles.find((item) => item.id === id);
      assert.ok(profile, `未知 profile ${id}`);
      if (method === 'DELETE') {
        state.profiles = state.profiles.filter((item) => item.id !== id);
        return { ok: true, id };
      }
      if (method === 'PATCH') {
        Object.assign(profile, data);
        return profile;
      }
      if (method === 'POST' && action === 'enable') {
        profile['enabled'] = true;
        return profile;
      }
      if (method === 'POST' && action === 'disable') {
        profile['enabled'] = false;
        return profile;
      }
      if (method === 'POST' && action === 'reset') {
        profile['state'] = 'healthy';
        profile['cooldownUntil'] = null;
        profile['lastFaultCode'] = null;
        profile['lastErrorSummary'] = null;
        return profile;
      }
    }
    if (path === '/api/keys' && method === 'GET') return state.secrets;
    if (path === '/api/keys' && method === 'POST') {
      state.keys += 1;
      const secret = String(data['secret'] ?? '');
      const view = {
        id: `key-${state.keys}`,
        provider: data['provider'],
        label: data['label'],
        masked: `sk-…${secret.slice(-4)}`,
        last4: secret.slice(-4),
      };
      state.secrets.push(view);
      return { __status: 201, body: view };
    }
    void calls;
    return {};
  });

  const { container, dom, flush, act } = await mountReactComponent(
    t,
    'features/agents/AgentList.js',
    'AgentList',
    { onOpenConnection: () => {} },
  );

  const card = container.querySelector('[data-testid="agent-card"]')!;
  assert.ok(card, '应渲染智能体卡片');
  const footer = card.querySelector('.agent-card-actions')!;
  assert.ok(footer);
  const orderedTexts = [...footer.querySelectorAll('a, button, summary')].map((node) =>
    (node.textContent ?? '').trim(),
  );
  const indexOf = (needle: string) => orderedTexts.findIndex((text) => text.includes(needle));
  const session = indexOf('会话');
  const connection = indexOf('连接详情');
  const poolButtonText = indexOf('账号池');
  const repair = indexOf('一键修复');
  const more = indexOf('•••');
  assert.ok(session >= 0 && connection >= 0 && poolButtonText >= 0 && repair >= 0 && more >= 0);
  assert.ok(session < connection && connection < poolButtonText && poolButtonText < repair && repair < more,
    `操作栏顺序应为 会话 | 连接详情 | 账号池 | 一键修复 | ...，实际 ${orderedTexts.join(' | ')}`);

  const poolButton = card.querySelector<HTMLButtonElement>('[data-testid="agent-account-pool"]')!;
  assert.equal(poolButton.textContent?.replace(/\s+/g, ' ').trim(), '账号池 (2)');
  assert.ok(poolButton.classList.contains('lw-secondary'));
  assert.equal(poolButton.getAttribute('aria-haspopup'), 'dialog');
  assert.match(poolButton.getAttribute('aria-label') ?? '', /Codex 主智能体 账号池（2）/);

  const dot = poolButton.querySelector('.account-pool-dot')!;
  assert.ok(dot, '存在熔断/冷却账号时应显示状态圆点');
  assert.equal(dot.getAttribute('data-state'), 'circuit_open', '存在熔断账号时显示红色圆点');
  assert.match(poolButton.getAttribute('aria-label') ?? '', /存在已熔断账号/);

  assert.equal(container.querySelector('[data-testid="account-pool-drawer"]'), null);
  await act(async () => {
    poolButton.click();
  });
  await flush(80);

  const drawer = container.querySelector('[data-testid="account-pool-drawer"]')!;
  assert.ok(drawer, '点击账号池应打开右侧管理抽屉');
  assert.equal(drawer.getAttribute('role'), 'dialog');
  assert.equal(drawer.getAttribute('aria-modal'), 'true');
  assert.match(drawer.querySelector('h2')?.textContent ?? '', /Codex 主智能体/);
  assert.equal(
    drawer.querySelector('[data-testid="account-pool-guardrail"]')?.textContent?.trim(),
    '同厂商订阅号已启用串行锁（并发=1）· 403/401 风控自动熔断',
  );
  assert.equal(drawer.querySelectorAll('[data-testid="account-profile-card"]').length, 2);
  const cardTexts = [...drawer.querySelectorAll('[data-testid="account-profile-card"]')].map(
    (node) => node.textContent ?? '',
  );
  assert.ok(cardTexts.some((text) => text.includes('Codex-冷却号') && text.includes('冷却中 · 剩余')));
  assert.ok(cardTexts.some((text) => text.includes('Codex-熔断号') && text.includes('已熔断')));
  assert.ok(drawer.textContent?.includes('重置冷却'));
  assert.ok(drawer.textContent?.includes('解除熔断'));
  assert.ok(drawer.querySelector<HTMLAnchorElement>('a[href="#/account-usage"]'));
  assert.match(drawer.textContent ?? '', /查看账户用量总览 ↗/);

  // 编辑：内联表单预填并可取消
  const openCard = [...drawer.querySelectorAll('[data-testid="account-profile-card"]')].find(
    (node) => (node.textContent ?? '').includes('Codex-熔断号'),
  )!;
  const editButton = [...openCard.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent?.trim() === '编辑',
  )!;
  await act(async () => {
    editButton.click();
  });
  const editForm = drawer.querySelector<HTMLFormElement>('[data-testid="account-pool-edit-form"] form')!;
  assert.ok(editForm, '点击编辑应在抽屉内联展开预填表单');
  assert.equal(editForm.querySelector<HTMLInputElement>('input[name="label"]')?.value, 'Codex-熔断号');
  assert.equal(
    editForm.querySelector<HTMLInputElement>('input[name="profileDir"]')?.value,
    'accounts/codex/open-1',
  );
  await act(async () => {
    [...editForm.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.trim() === '取消')!
      .click();
  });
  assert.equal(drawer.querySelector('[data-testid="account-pool-edit-form"]'), null);

  // 抽屉内新增 api_key 账号：密码框提交到加密保险库，提交请求体不含明文，界面不回显明文
  await act(async () => {
    drawer.querySelector<HTMLButtonElement>('[data-testid="account-pool-add"]')!.click();
  });
  const form = drawer.querySelector<HTMLFormElement>('[data-testid="account-pool-create-form"] form')!;
  assert.ok(form, '点击 + 添加账号应内联展开表单');
  assert.match(form.textContent ?? '', /采用原生 CLI \+ Profile 目录隔离，不反代 OAuth；消费级订阅同机自动串行执行。/);
  const labelInput = form.querySelector<HTMLInputElement>('input[name="label"]')!;
  await act(async () => {
    setFieldValue(dom, labelInput, 'Codex-新号');
  });
  const billing = form.querySelector<HTMLSelectElement>('select[name="billingType"]')!;
  await act(async () => {
    setFieldValue(dom, billing, 'api_key');
  });
  const secretInput = form.querySelector<HTMLInputElement>('input[name="apiKey"]')!;
  assert.ok(secretInput, '选择 api_key 后应展示密钥密码框');
  assert.equal(secretInput.type, 'password');
  assert.equal(secretInput.value, '');
  const plaintext = 'sk-test-secret-123456';
  await act(async () => {
    setFieldValue(dom, secretInput, plaintext);
  });
  await act(async () => {
    form.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  await flush(80);

  const created = calls.find((call) => call.method === 'POST' && call.path === '/api/account-profiles');
  assert.ok(created, '应创建 Profile');
  assert.equal('apiKey' in (created!.body as Record<string, unknown>), false, 'Profile 创建请求体不得包含明文密钥');
  const secretPost = calls.find((call) => call.method === 'POST' && call.path === '/api/keys');
  assert.ok(secretPost, '应通过加密保险库接口保存 API Key');
  assert.deepEqual(secretPost!.body, {
    provider: 'account-profile',
    label: 'new-3',
    secret: plaintext,
  });
  assert.equal(container.querySelectorAll('[data-testid="account-profile-card"]').length, 3);
  assert.ok(!dom.window.document.body.innerHTML.includes(plaintext), '提交后页面不得回显明文凭据');
  assert.match(container.querySelector('[data-testid="account-pool-drawer"]')?.textContent ?? '', /Codex-新号/);
  assert.match(
    container.querySelector('[data-testid="account-pool-drawer"]')?.textContent ?? '',
    /密钥 sk-…3456/,
    '只展示加密保险库返回的掩码',
  );

  // 删除需要二次确认：取消不删除；确认后调用 DELETE 并刷新卡片数量
  const deleteCard = [...container.querySelectorAll('[data-testid="account-profile-card"]')].find(
    (node) => (node.textContent ?? '').includes('Codex-新号'),
  )!;
  await act(async () => {
    [...deleteCard.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.getAttribute('aria-label') === '删除 Codex-新号')!
      .click();
  });
  const confirmBox = deleteCard.querySelector('.acct-confirm')!;
  assert.ok(confirmBox, '点击删除后应出现二次确认');
  assert.match(confirmBox.textContent ?? '', /确认删除账号「Codex-新号」/);
  await act(async () => {
    [...confirmBox.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.trim() === '取消')!
      .click();
  });
  assert.equal(deleteCard.querySelector('.acct-confirm'), null);
  assert.equal(
    calls.some((call) => call.method === 'DELETE' && call.path === '/api/account-profiles/new-3'),
    false,
    '取消二次确认不应发出删除请求',
  );
  await act(async () => {
    [...deleteCard.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.getAttribute('aria-label') === '删除 Codex-新号')!
      .click();
  });
  const confirmAgain = deleteCard.querySelector('.acct-confirm')!;
  await act(async () => {
    [...confirmAgain.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.trim() === '确认删除')!
      .click();
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
  await flush(70);
  assert.ok(
    calls.some(
      (call) =>
        call.method === 'DELETE' &&
        call.path === `/api/account-profiles/new-3`,
    ),
    '确认删除应调用 DELETE /api/account-profiles/:id',
  );
  assert.equal(
    [...container.querySelectorAll('[data-testid="account-profile-card"]')].filter((node) =>
      (node.textContent ?? '').includes('Codex-新号'),
    ).length,
    0,
  );
  assert.equal(container.querySelectorAll('[data-testid="account-profile-card"]').length, 2);
});

test('TAN-11217 轮巡展开面板：存在接力日志时展示紧凑轨迹与最早恢复倒计时', async (t) => {
  const future = new Date(Date.now() + 2 * 3600_000 + 25 * 60_000).toISOString();
  const rows = [
    relayRow(21, new Date(Date.now() - 60_000).toISOString(), {
      sourceProfileLabel: 'Codex-主号',
      sourceProvider: 'codex',
      targetProfileLabel: 'Antigravity-主号',
      targetProvider: 'antigravity',
      faultCode: 'quota-exhausted',
      mode: 'cross-tool-handoff',
      result: 'succeeded',
    }),
    relayRow(22, new Date(Date.now() - 30_000).toISOString(), {
      sourceProfileLabel: 'Antigravity-主号',
      sourceProvider: 'antigravity',
      targetProfileLabel: null,
      faultCode: 'rate-limited',
      mode: 'native-resume',
      result: 'exhausted',
      earliestResetAt: future,
    }),
  ];
  let loadedIssue = '';
  const first = await mountReactComponent(
    t,
    'features/accounts/IssueRelayTrajectory.js',
    'IssueRelayTrajectory',
    {
      issueId: 'issue-TAN-1',
      loadTimeline: async (issueId: string) => {
        loadedIssue = issueId;
        return rows;
      },
    },
  );
  assert.equal(loadedIssue, 'issue-TAN-1');
  const region = first.container.querySelector('[data-testid="relay-trajectory"]')!;
  assert.ok(region, '存在接力事件时轮巡展开面板应渲染轨迹');
  assert.match(
    region.textContent ?? '',
    /Codex-主号 额度耗尽 → 跨工具接力至 Antigravity-主号/,
  );
  assert.match(region.textContent ?? '', /同工具原生 Resume/);
  assert.match(region.textContent ?? '', /预计最早恢复时间/);
  assert.match(region.querySelector('[data-testid="relay-earliest-reset"]')?.textContent ?? '', /剩余 2h/);
  assert.equal(region.querySelectorAll('[data-testid="relay-trajectory-item"]').length, 2);
  await first.act(async () => {
    first.root.unmount();
  });

  // 没有接力事件时不渲染任何占位节点（保持现有事项/轮巡面板不变）
  const empty = await mountReactComponent(
    t,
    'features/accounts/IssueRelayTrajectory.js',
    'IssueRelayTrajectory',
    {
      issueId: 'issue-TAN-2',
      loadTimeline: async () => [relayRow(30, new Date().toISOString(), {}), {
        id: 31,
        action: '安全接力已启动',
        detail: 'not an account relay',
        createdAt: new Date().toISOString(),
      }],
    },
  );
  assert.equal(empty.container.querySelector('[data-testid="relay-trajectory"]'), null);
});

test('会话登录引导按智能体过滤账号，未登录账号不计入可用数，可直接网页登录或添加账号', async (t) => {
  const state = setupUsageState();
  const handler = usageHandler(state, []);
  installFetch((url, method, body) => {
    if (url.pathname === '/api/account-profiles/usage') {
      return { items: { p1: { loggedIn: false }, p4: { loggedIn: true } } };
    }
    return handler(url, method, body);
  });
  const { container, act } = await mountReactComponent(t, 'features/accounts/AccountUsagePage.js',
    'AccountUsagePage', { now: NOW }, '#/account-usage?agentId=agent-1');
  assert.match(container.querySelector('[data-testid="acc-kpi-healthy"]')!.textContent!, /1\s*\/\s*4/);
  assert.equal(container.querySelector('tr[data-profile-id="p4"]'), null);
  assert.match(container.querySelector('tr[data-profile-id="p1"]')!.textContent!, /打开网页登录/);
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="acc-add-account"]')!.click());
  assert.ok(container.querySelector('form[aria-label="添加账号"]'));
});

test('账号管理页面提供删除按钮与二次确认，确认后调用 DELETE 接口并刷新列表', async (t) => {
  const state = setupUsageState();
  const handler = usageHandler(state, []);
  const deletedUrls: string[] = [];
  installFetch((url, method, body) => {
    if (method === 'DELETE' && url.pathname.startsWith('/api/account-profiles/')) {
      deletedUrls.push(url.pathname);
      const id = decodeURIComponent(url.pathname.slice('/api/account-profiles/'.length));
      state.profiles = state.profiles.filter((item) => item.id !== id);
      return { ok: true, id };
    }
    return handler(url, method, body);
  });
  const { container, act } = await mountReactComponent(
    t,
    'features/accounts/AccountUsagePage.js',
    'AccountUsagePage',
    { now: NOW },
    '#/account-usage',
  );
  const row = container.querySelector('tr[data-profile-id="p2"]')!;
  const delBtn = row.querySelector<HTMLButtonElement>('[data-testid="acc-delete-account"]')!;
  assert.ok(delBtn, '账号管理表格每行应展示删除按钮');
  await act(async () => delBtn.click());
  assert.ok(container.querySelector('[data-testid="acc-delete-confirm"]'), '点击删除应打开二次确认对话框');
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[data-testid="acc-delete-confirm-submit"]')!.click(),
  );
  assert.deepEqual(deletedUrls, ['/api/account-profiles/p2']);
  assert.equal(container.querySelector('tr[data-profile-id="p2"]'), null, '删除后列表应立即移除该账号');
});
