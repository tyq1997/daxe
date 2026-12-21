/** TAN-10083 回归：token 注入（localStorage / 桌面桥兜底 / 服务端 401）。 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import { buildApp } from '../apps/server/src/app.ts';
import { createApiClient, defaultToken } from '../apps/web/src/lib/api.ts';

function dom(): { window: JSDOM['window'] } {
  const jsdom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:5199/' });
  globalThis.window = jsdom.window as unknown as Window & typeof globalThis;
  globalThis.document = jsdom.window.document as unknown as Document;
  globalThis.localStorage = jsdom.window.localStorage;
  return { window: jsdom.window };
}

test('defaultToken：localStorage 优先；缺失时回退桌面桥 window.__daexDesktop.token', () => {
  const { window } = dom();
  window.localStorage.clear();
  assert.equal(defaultToken(), null);

  (globalThis as unknown as { __daexDesktop?: { token: string } }).__daexDesktop = { token: 'desk-token' };
  assert.equal(defaultToken(), 'desk-token', 'preload 在 about:blank 写入丢失时应回退桌面桥');

  window.localStorage.setItem('daex.token', 'local-token');
  assert.equal(defaultToken(), 'local-token', 'localStorage 优先');
});

test('createApiClient：桌面桥 token 也会注入 x-daex-token', async () => {
  const { window } = dom();
  window.localStorage.clear();
  (globalThis as unknown as { __daexDesktop?: { token: string } }).__daexDesktop = { token: 'desk-token' };

  const seen: Array<Record<string, string>> = [];
  const client = createApiClient({
    fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch,
  });
  await client.post('/api/demo/seed', {});
  assert.equal(seen[0]?.['x-daex-token'] ?? seen[0]?.['X-Daex-Token'], 'desk-token');
});

test('服务端：/api/demo/seed 带 token 200；缺 token 401（回归基线）', async (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-token-'));
  const app = buildApp({
    env: { AUTH_TOKEN: 'token-1', LOG_LEVEL: 'silent', DAEX_DB_PATH: join(dir, 'daex.db') },
  });
  t.after(async () => {
    await app.close();
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows */
    }
  });

  const unauthorized = await app.inject({ method: 'POST', url: '/api/demo/seed', payload: {} });
  assert.equal(unauthorized.statusCode, 401, unauthorized.body);
  assert.match(unauthorized.body, /x-daex-token|UNAUTHORIZED/);

  const ok = await app.inject({
    method: 'POST',
    url: '/api/demo/seed',
    headers: { 'x-daex-token': 'token-1', 'content-type': 'application/json' },
    payload: {},
  });
  assert.equal(ok.statusCode, 200, ok.body);
});

test('onboarding.ensureDesktopToken：从桌面桥补写 daex.token，供 401 重试', async () => {
  const { ensureDesktopToken } = await import('../apps/web/src/features/onboarding/mount.ts');
  const map = new Map<string, string>();
  const storage = { setItem: (k: string, v: string) => void map.set(k, v) };

  (globalThis as unknown as { daexDesktop?: unknown }).daexDesktop = {
    getSession: async () => ({ token: 'bridge-token', baseUrl: 'http://127.0.0.1:5199' }),
  };
  delete (globalThis as unknown as { __daexDesktop?: unknown }).__daexDesktop;

  assert.equal(await ensureDesktopToken(storage), true);
  assert.equal(map.get('daex.token'), 'bridge-token');

  // 没有桥/没有 token：返回 false，不写脏值
  (globalThis as unknown as { daexDesktop?: unknown }).daexDesktop = {};
  const map2 = new Map<string, string>();
  assert.equal(await ensureDesktopToken({ setItem: (k: string, v: string) => void map2.set(k, v) }), false);
  assert.equal(map2.has('daex.token'), false);
});
