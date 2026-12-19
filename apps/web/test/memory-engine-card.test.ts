import { emitWeb } from './emit-web.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { after } from 'node:test';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

let outDirPromise: Promise<string> | null = null;
let createdOutDir: string | null = null;
async function compileWeb(): Promise<string> {
  outDirPromise ??= (async () => {
    const outDir = mkdtempSync(join(process.cwd(), 'apps/web', '.tmp-memory-engine-'));
    createdOutDir = outDir;
    const configPath = join(process.cwd(), 'apps/web/tsconfig.json');
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, join(process.cwd(), 'apps/web'));
    emitWeb(parsed, outDir);
    return outDir;
  })();
  return outDirPromise;
}
after(() => {
  if (createdOutDir) rmSync(createdOutDir, { recursive: true, force: true });
});

const config = {
  backend: 'builtin' as const,
  stored: true,
  embedding: {
    baseUrl: 'https://embed.example.test/v1', model: 'text-embedding-test',
    apiKey: { configured: false, masked: null, source: null },
  },
  deriver: {
    enabled: true, batchThreshold: 15, cooldownMs: 600_000, baseUrl: '', model: '',
    apiKey: { configured: false, masked: null, source: null },
  },
  honcho: {
    baseUrl: 'https://api.honcho.dev', workspacePrefix: 'daxe',
    apiKey: { configured: false, masked: null, source: null },
  },
  updatedAt: null,
};

test('DOM：记忆引擎配置卡片可保存 builtin 配置、回显迁移进度并显示内置引擎健康状态', async () => {
  const outDir = await compileWeb();
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/#/kb', pretendToBeVisual: true,
  });
  const { window } = dom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Event = window.Event as unknown as typeof Event;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;

  const { createRoot } = await import('react-dom/client');
  const { createElement } = await import('react');
  const { MemoryEngineCard } = await import(pathToFileURL(join(outDir, 'features/kb/MemoryEngineCard.js')).href);

  const gets: string[] = [];
  const puts: Array<{ url: string; body: Record<string, unknown> }> = [];
  const api = {
    get: async (url: string) => {
      gets.push(url);
      if (url.endsWith('/engine-config')) return config;
      return {
        configured: true, workspace: 'sqlite-memory-test', engine: 'sqlite-fts5',
        message: '内置轻量记忆引擎 · 在线',
      };
    },
    put: async (url: string, body: Record<string, unknown>) => {
      puts.push({ url, body });
      return { ...config, backend: body['backend'] === 'honcho' ? 'honcho' : 'builtin' };
    },
    post: async (url: string) => {
      assert.equal(url, '/api/agent-memory/migrate-from-honcho');
      return {
        ok: true, switchedToBuiltin: true, sessionsScanned: 2, sessionsMigrated: 2,
        messagesScanned: 5, messagesMigrated: 5, duplicatesSkipped: 0,
        unmappedSessions: 0, durationMs: 42,
      };
    },
  } as never;

  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  const waitFor = async (predicate: () => boolean, timeoutMs = 3000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  };

  root.render(createElement(MemoryEngineCard, {
    api, teams: [{ id: 'team-dcl', name: 'Daxe' }],
  } as never));

  await waitFor(() => Boolean(container.querySelector('summary')));
  const summary = container.querySelector('summary')!;
  assert.match(summary.textContent ?? '', /记忆引擎配置/);
  summary.click();
  await waitFor(() => container.textContent?.includes('内置轻量混合引擎（推荐・免 WSL）') ?? false);
  assert.match(container.textContent ?? '', /内置轻量记忆引擎 · 在线/);
  assert.equal(container.querySelector<HTMLInputElement>('input[type="url"]')?.value, 'https://embed.example.test/v1');

  container.querySelector<HTMLButtonElement>('.memory-engine-card__actions .lw-primary')!.click();
  await waitFor(() => puts.length === 1 && (container.textContent?.includes('已保存并生效') ?? false));
  assert.equal(puts[0]!.url, '/api/agent-memory/engine-config');
  assert.equal(puts[0]!.body['backend'], 'builtin');
  assert.equal(puts[0]!.body['teamId'], 'team-dcl');
  assert.deepEqual(puts[0]!.body['deriver'], {
    enabled: true, batchThreshold: 15, cooldownMs: 600_000, baseUrl: '', model: '',
  });

  container.querySelector<HTMLButtonElement>('[data-testid="memory-migrate-btn"]')!.click();
  await waitFor(() => Boolean(container.querySelector('[data-testid="memory-migration-stats"]')));
  const stats = container.querySelector('[data-testid="memory-migration-stats"]')!.textContent ?? '';
  assert.match(stats, /已迁移 2 个会话/);
  assert.match(stats, /5 条消息/);
  assert.match(stats, /已切回内置 SQLite 记忆引擎/);
  await waitFor(() => gets.filter((url) => url.endsWith('/engine-config')).length >= 2);
  root.unmount();
});
