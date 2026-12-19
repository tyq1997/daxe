import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import ts from 'typescript';
import type { act as actFn } from 'react';
import { emitWeb } from './emit-web.ts';

// React 生产构建不支持 act；与 verify 的测试环境保持一致。
process.env['NODE_ENV'] = 'test';

let builtDir: string | null = null;

async function loadModules(t: TestContext) {
  if (!builtDir) {
    builtDir = mkdtempSync(join(process.cwd(), 'apps/web/.tmp-mcp-health-'));
    const configPath = join(process.cwd(), 'apps/web/tsconfig.json');
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, join(process.cwd(), 'apps/web'));
    emitWeb(parsed, builtDir);
  }
  t.after(() => {
    if (!builtDir) return;
    try {
      rmSync(builtDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      /* Windows 偶发文件占用，交给临时目录清理 */
    }
  });
  const logic = await import(pathToFileURL(join(builtDir, 'features/agents/mcp-health/logic.js')).href);
  const ui = await import(pathToFileURL(join(builtDir, 'features/agents/mcp-health/McpHealth.js')).href);
  return { logic, ui };
}

function health(overrides: Record<string, unknown> = {}) {
  return {
    state: 'unverified',
    reason: 'no_client_evidence',
    summary: '尚未巡检',
    detail: null,
    checkedAt: '2026-12-18T12:00:00.000Z',
    evidenceAt: null,
    evidenceSource: 'none',
    toolCount: null,
    clientPlatform: null,
    clientVersion: null,
    clientTools: [],
    keyToolsMissing: [],
    evidenceChannel: null,
    suggestedAction: 'retry',
    nextRetryAt: null,
    ...overrides,
  };
}

const agent = {
  id: 'agent-1',
  name: 'DSH',
  enabled: true,
  deviceId: null,
  scope: 'local',
};
const status = { status: 'idle', lastHeartbeatAt: '2026-12-18T12:00:00.000Z' };

test('M04 投影：客户端回报 5 个工具才判正常，服务端握手不冒充原生工具', async (t) => {
  const { buildMcpView } = (await loadModules(t)).logic;
  const view = buildMcpView(agent, status, {
    id: 'agent-1',
    health: health({
      state: 'healthy',
      reason: 'ok',
      summary: '客户端回报 5 个工具可用',
      evidenceSource: 'client_report',
      evidenceAt: '2026-12-18T11:59:00.000Z',
      toolCount: 5,
      clientTools: ['mcp__daxe__search_issues'],
      evidenceChannel: 'local',
      suggestedAction: 'none',
    }),
  });
  assert.equal(view.health, 'ready');
  assert.equal(view.tools, 5);
  assert.equal(view.evidenceSourceLabel, '客户端回报');
  const called = buildMcpView(agent, status, { id: 'agent-1', health: health({
    state: 'healthy', reason: 'ok', evidenceSource: 'tool_call', evidenceChannel: 'local',
  }) });
  assert.equal(called.health, 'ready');
  assert.equal(called.tools, null);
  assert.equal(called.evidenceSourceLabel, '实际工具调用');
  assert.equal(called.evidence[2].status, 'pass');
  assert.equal(called.evidence[3].status, 'pass');
  assert.equal(view.evidence[0]!.status, 'pass');
  assert.equal(view.evidence[1]!.status, 'pass');
  assert.equal(view.evidence[3]!.status, 'pass');
  assert.equal(view.action, undefined);
});

test('M04 投影：无证据显示未知而不是 0 个工具/正常', async (t) => {
  const { buildMcpView, mcpToolCountLabel } = (await loadModules(t)).logic;
  const view = buildMcpView(agent, status, {
    id: 'agent-1',
    health: health({
      state: 'unverified',
      reason: 'no_client_evidence',
      summary: '尚未巡检',
      checkedAt: null,
      toolCount: null,
    }),
  });
  assert.equal(view.health, 'unknown');
  assert.equal(view.tools, null);
  assert.equal(mcpToolCountLabel(view.tools), '工具数未知');
  assert.equal(view.evidence[3]!.status, 'unknown');
  assert.equal(view.action?.kind, 'guide');
});

test('M04 投影：客户端可信观测 0 个工具是异常，不是正常', async (t) => {
  const { buildMcpView, mcpToolCountLabel } = (await loadModules(t)).logic;
  const view = buildMcpView(agent, status, {
    id: 'agent-1',
    health: health({
      state: 'awaiting_reload',
      reason: 'tools_missing',
      summary: '客户端报告工具集为空',
      evidenceSource: 'client_report',
      evidenceAt: '2026-12-18T11:59:00.000Z',
      toolCount: 0,
      evidenceChannel: 'local',
      suggestedAction: 'reload_client',
    }),
  });
  assert.equal(view.health, 'reload');
  assert.equal(view.tools, 0);
  assert.equal(mcpToolCountLabel(view.tools), '0 个工具');
  assert.equal(view.evidence[3]!.status, 'fail');
  assert.notEqual(view.health, 'ready');
  assert.equal(view.action?.kind, 'repair');
});

test('M04 投影：远程只展示设备通道回报来源与时间', async (t) => {
  const { buildMcpView } = (await loadModules(t)).logic;
  const view = buildMcpView(
    { ...agent, deviceId: 'device-9', scope: 'remote' },
    status,
    {
      id: 'agent-1',
      health: health({
        state: 'healthy',
        reason: 'ok',
        summary: '远程回报 12 个工具',
        evidenceSource: 'client_report',
        evidenceAt: '2026-12-18T11:59:00.000Z',
        toolCount: 12,
        clientVersion: '0.3.0-rc.2',
        evidenceChannel: 'remote',
        suggestedAction: 'none',
      }),
    },
  );
  assert.equal(view.remote, true);
  assert.equal(view.evidenceChannel, 'remote');
  assert.match(view.evidenceAtLabel, /2026/);
  assert.equal(view.evidence[3]!.note.includes('远程设备通道'), true);
});

test('M04 动作：凭据撤销只能重新授权，配置缺失才走安全恢复', async (t) => {
  const { buildMcpView, mcpGuidanceFor } = (await loadModules(t)).logic;
  const revoked = buildMcpView(agent, status, {
    id: 'agent-1',
    health: health({
      state: 'failed',
      reason: 'credential_revoked',
      summary: 'MCP 凭据已撤销，需要重新授权',
      evidenceSource: 'config',
      suggestedAction: 'reauthorize',
    }),
  });
  assert.equal(revoked.health, 'failed');
  assert.equal(revoked.action?.kind, 'authorize');
  assert.equal(revoked.evidence[1]!.status, 'fail');
  assert.equal(mcpGuidanceFor(revoked).href, '#/settings/connection');

  const missing = buildMcpView(agent, status, {
    id: 'agent-1',
    health: health({
      state: 'failed',
      reason: 'config_missing',
      summary: '未找到配置',
      evidenceSource: 'config',
      suggestedAction: 'repair_config',
    }),
    client: { safeReload: 'restart_profile', safeReloadNote: '重启 profile 后生效' },
  });
  assert.equal(missing.action?.kind, 'repair');
  assert.equal(missing.evidence[0]!.status, 'fail');
});

test('M04 动作：不支持原生 MCP 的平台只给验证引导', async (t) => {
  const { buildMcpView } = (await loadModules(t)).logic;
  const view = buildMcpView(
    { ...agent, name: 'WorkBuddy' },
    status,
    {
      id: 'agent-1',
      health: health({ state: 'unverified', reason: 'no_client_evidence' }),
      client: { safeReload: 'unsupported', runtimeToolQuery: 'unsupported', verification: 'unsupported' },
    },
  );
  assert.equal(view.health, 'unknown');
  assert.equal(view.action?.kind, 'guide');
  assert.equal(view.evidence[0]!.note.includes('客户端自行管理'), true);
  assert.equal(view.evidence[3]!.status, 'unknown');
});

test('M04 恢复中：没有新证据时保持自动修复中', async (t) => {
  const { buildMcpView } = (await loadModules(t)).logic;
  const view = buildMcpView(agent, status, {
    id: 'agent-1',
    health: health({
      state: 'unverified',
      reason: 'no_client_evidence',
      summary: '等待客户端工具清单',
      evidenceSource: 'none',
      toolCount: null,
      evidenceChannel: 'local',
      suggestedAction: 'retry',
    }),
    recovery: {
      status: 'awaiting_evidence',
      reason: 'client_configured',
      message: '已登记恢复，等待客户端新的工具清单',
      nextStep: '请重新加载客户端后复查',
      attempts: 1,
      maxAttempts: 3,
      startedAt: '2026-12-18T12:00:00.000Z',
      finishedAt: null,
      nextRetryAt: '2026-12-18T12:05:00.000Z',
      evidenceAt: null,
      evidenceSource: null,
      backupPath: null,
      credentialRenewed: false,
    },
  });
  assert.equal(view.health, 'repairing');
  assert.match(view.summary, /等待新的运行时证据/);
  assert.match(view.reason, /等待客户端新的工具清单/);
  assert.equal(view.action, undefined);
  assert.equal(view.evidence.every((item) => item.status === 'busy'), true);
});

test('M04 合并：只接收健康字段，不把 repairNote 写进 health', async (t) => {
  const { mergeMcpHealth } = (await loadModules(t)).logic;
  const existing = { id: 'agent-1', client: { safeReload: 'restart_profile' }, health: health({ state: 'healthy' }) };
  const merged = mergeMcpHealth(existing, 'agent-1', {
    id: 'agent-1',
    repairNote: '已登记',
    state: 'unverified',
    reason: 'no_client_evidence',
    summary: '等待证据',
    recovery: { status: 'awaiting_evidence' },
  } as never);
  assert.equal(merged.health?.state, 'unverified');
  assert.equal((merged.health as unknown as Record<string, unknown>)['repairNote'], undefined);
  assert.equal(merged.client?.safeReload, 'restart_profile');
});

test('M04 脱敏：诊断文本不保留令牌', async (t) => {
  const { redactMcpText } = (await loadModules(t)).logic;
  const text = redactMcpText('请求失败 Authorization: Bearer daxe_mcp_abc123 和 eyJabcdefgh.abcdefgh.abcdefgh');
  assert.equal(/daxe_mcp_|Bearer\s+daxe_mcp|eyJabcdefgh/.test(text), false);
  assert.match(text, /已隐藏/);
});

test('M04 批量：修复中的连接不进入复查 id', async (t) => {
  const { mcpCheckableIds } = (await loadModules(t)).logic;
  const items = [
    { id: 'a', mcp: { health: 'ready' } },
    { id: 'b', mcp: { health: 'repairing' } },
    { id: 'c', mcp: { health: 'failed' } },
  ] as never;
  assert.deepEqual(mcpCheckableIds(items), ['a', 'c']);
});

async function mountDetail(
  t: TestContext,
  props: Record<string, unknown>,
): Promise<{ container: HTMLElement; act: typeof actFn; root: { unmount(): void } }> {
  const { ui } = await loadModules(t);
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { pretendToBeVisual: true });
  const g = globalThis as unknown as Record<string, unknown>;
  g['window'] = dom.window;
  g['document'] = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
  g['HTMLElement'] = dom.window.HTMLElement;
  g['IS_REACT_ACT_ENVIRONMENT'] = true;
  g['Event'] = dom.window.Event;
  t.after(() => dom.window.close());
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  await React.act(async () => {
    root.render(React.createElement(ui.McpConnectionDetail, props as never));
  });
  return { container, act: React.act, root };
}

test('M04 详情：四层证据、长错误折叠、隐藏令牌、执行中禁用按钮', async (t) => {
  const { buildMcpView } = (await loadModules(t)).logic;
  const view = buildMcpView(
    { ...agent, name: '非常长的备注名称 研发笔记本 DSH 连接' },
    status,
    {
      id: 'agent-1',
      health: health({
        state: 'failed',
        reason: 'auth_failed',
        summary: 'MCP 握手被拒绝，凭据未通过鉴权',
        detail:
          '这是一段很长的错误说明，用来验证默认折叠和脱敏；'.repeat(5) +
          ' Authorization: Bearer daxe_mcp_super_secret_token_value。',
        evidenceSource: 'server_handshake',
        toolCount: null,
        suggestedAction: 'reauthorize',
      }),
    },
  );
  const baseProps = {
    agent: { ...view, action: { kind: 'guide', label: '查看重新授权步骤' } },
    checking: false,
    notice: '',
    guidance: { title: '重新授权 Daxe MCP', items: ['打开设置'], href: '#/settings/connection' },
    onCheck: () => {},
    onAction: () => {},
    onDismissGuidance: () => {},
  };
  const first = await mountDetail(t, baseProps);
  const { container, act } = first;
  const text = container.textContent ?? '';
  assert.match(text, /连接失败/);
  for (const label of ['连接配置', '授权凭据', '服务握手', '原生工具']) assert.match(text, new RegExp(label));
  assert.equal(/daxe_mcp_super_secret_token_value/.test(text), false);
  assert.match(text, /已隐藏/);
  assert.match(text, /展开完整原因/);
  assert.match(text, /重新授权 Daxe MCP/);
  await act(async () => {
    container.querySelector<HTMLButtonElement>('.mh-link-btn')!.click();
  });
  assert.equal(container.querySelector('.mh-link-btn'), null);
  await act(async () => {
    first.root.unmount();
  });

  const second = await mountDetail(t, { ...baseProps, checking: true });
  assert.match(second.container.textContent ?? '', /检查中/);
  assert.match(second.container.textContent ?? '', /处理中，请稍候/);
  assert.equal(
    second.container.querySelector<HTMLButtonElement>('[data-testid="mcp-recheck"]')!.disabled,
    true,
  );
  assert.equal(
    second.container.querySelector<HTMLButtonElement>('[data-testid="mcp-action"]')!.disabled,
    true,
  );
  assert.equal(
    second.container.querySelector('[data-testid="mcp-connection-detail"]')?.getAttribute('aria-busy'),
    'true',
  );
});

test('M04 卡片：未知工具数不显示 0，远程显示回报来源与时间', async (t) => {
  const { ui, logic } = await loadModules(t);
  const React = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const unknown = logic.buildMcpView(agent, status, { id: 'agent-1', health: health() });
  const unknownHtml = renderToStaticMarkup(React.createElement(ui.McpCardSummary, { agent: unknown }));
  assert.match(unknownHtml, /工具数未知/);
  assert.equal(/0 个工具/.test(unknownHtml), false);
  assert.match(unknownHtml, /尚未验证/);

  const remote = logic.buildMcpView(
    { ...agent, deviceId: 'device-9', scope: 'remote' },
    status,
    {
      id: 'agent-1',
      health: health({
        state: 'healthy',
        reason: 'ok',
        summary: '远程回报 12 个工具',
        evidenceSource: 'client_report',
        evidenceAt: '2026-12-18T11:59:00.000Z',
        toolCount: 12,
        evidenceChannel: 'remote',
        suggestedAction: 'none',
      }),
    },
  );
  const remoteHtml = renderToStaticMarkup(React.createElement(ui.McpCardSummary, { agent: remote }));
  assert.match(remoteHtml, /远程回报/);
  assert.match(remoteHtml, /2026/);
  assert.match(remoteHtml, /12 个工具/);
  assert.match(remoteHtml, /正常/);
});
