import { emitWeb } from './emit-web.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import ts from 'typescript';
import type { act as actFn } from 'react';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  closed = false;
  readonly url: string;

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  close(): void {
    this.closed = true;
  }

  emit(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent<string>);
  }
}

function item(agentId: string, name: string, status: string) {
  return {
    agentId,
    name,
    status,
    enabled: status !== 'paused',
    activeRuns: status === 'working' ? 1 : 0,
    queuedRuns: 0,
    currentRunId: null,
    currentIssueId: null,
    lastHeartbeatAt: new Date().toISOString(),
    lastError: status === 'error' ? 'boom' : null,
    progress: null,
    message: null,
    updatedAt: new Date().toISOString(),
  };
}

async function mountPanel(t: TestContext): Promise<{ container: HTMLElement; root: { unmount(): void }; act: typeof actFn }> {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { pretendToBeVisual: true });
  const g = globalThis as unknown as Record<string, unknown>;
  g['window'] = dom.window;
  g['document'] = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
  g['HTMLElement'] = dom.window.HTMLElement;
  g['IS_REACT_ACT_ENVIRONMENT'] = true;
  g['Event'] = dom.window.Event;

  const outDir = mkdtempSync(join(process.cwd(), 'apps/web/.tmp-agent-status-'));
  t.after(() => {
    try { rmSync(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* ignore */ }
  });
  const configPath = join(process.cwd(), 'apps/web/tsconfig.json');
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, join(process.cwd(), 'apps/web'));
  emitWeb(parsed, outDir);
  const outFile = join(outDir, 'features/agents/AgentStatusPanel.js');
  const { AgentStatusPanel } = await import(pathToFileURL(outFile).href);
  const { createElement, act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(AgentStatusPanel));
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  return { container, root, act };
}

test('DOM：初始 idle → SSE working → SSE idle，徽标与 counts 同步', async (t) => {
  FakeEventSource.instances = [];
  const payload = { type: 'agent_status', items: [item('a1', 'Alpha', 'idle')], counts: { idle: 1, working: 0, offline: 0, error: 0, paused: 0 } };
  (globalThis as unknown as Record<string, unknown>)['fetch'] = async () =>
    new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  (globalThis as unknown as Record<string, unknown>)['EventSource'] = FakeEventSource;
  const { container, root, act } = await mountPanel(t);

  assert.equal(container.querySelector('[data-testid="agent-status-badge"]')?.getAttribute('data-status'), 'idle');
  assert.match(container.querySelector('[data-testid="agent-status-counts"]')?.textContent ?? '', /空闲 1/);

  const source = FakeEventSource.instances[0]!;
  await act(async () => {
    source.emit({ type: 'agent_status', items: [item('a1', 'Alpha', 'working')], counts: { idle: 0, working: 1, offline: 0, error: 0, paused: 0 } });
  });
  assert.equal(container.querySelector('[data-testid="agent-status-badge"]')?.getAttribute('data-status'), 'working');
  assert.match(container.querySelector('[data-testid="agent-status-counts"]')?.textContent ?? '', /工作中 1/);

  await act(async () => {
    source.emit({ type: 'agent_status', items: [item('a1', 'Alpha', 'idle')], counts: { idle: 1, working: 0, offline: 0, error: 0, paused: 0 } });
  });
  assert.equal(container.querySelector('[data-testid="agent-status-badge"]')?.getAttribute('data-status'), 'idle');
  await act(async () => { root.unmount(); });
});

test('DOM：offline / error / paused 均有徽标与计数', async (t) => {
  FakeEventSource.instances = [];
  const payload = {
    type: 'agent_status',
    items: [item('a1', 'Off', 'offline'), item('a2', 'Err', 'error'), item('a3', 'Pause', 'paused')],
    counts: { offline: 1, idle: 0, working: 0, error: 1, paused: 1 },
  };
  (globalThis as unknown as Record<string, unknown>)['fetch'] = async () =>
    new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  (globalThis as unknown as Record<string, unknown>)['EventSource'] = FakeEventSource;
  const { container, root, act } = await mountPanel(t);
  const statuses = [...container.querySelectorAll('[data-testid="agent-status-badge"]')].map((el) => el.getAttribute('data-status'));
  assert.deepEqual(statuses, ['offline', 'error', 'paused']);
  assert.match(container.textContent ?? '', /离线 1/);
  assert.match(container.textContent ?? '', /错误 1/);
  assert.match(container.textContent ?? '', /已暂停 1/);
  await act(async () => { root.unmount(); });
});
