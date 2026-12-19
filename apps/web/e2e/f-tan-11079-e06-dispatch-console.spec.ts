import { test, expect } from '@playwright/test';

const TOKEN = process.env.E2E_TOKEN ?? 'e2e-token';
const headers = { 'x-daex-token': TOKEN };

test('E06-00 真实接口冒烟：只读队列/审计/阻塞原因可用且不含凭据字段', async ({ request }) => {
  for (const path of ['/api/dispatch/queue', '/api/dispatch/recent', '/api/dispatch/audit', '/api/dispatch/blockers']) {
    const response = await request.get(path, { headers });
    expect(response.status(), `${path} 应为 200`).toBe(200);
    const text = JSON.stringify(await response.json()).toLocaleLowerCase();
    for (const forbidden of ['authorization', 'bearer ', 'api_key', 'device_token']) {
      expect(text.includes(forbidden), `${path} 不应包含 ${forbidden}`).toBeFalsy();
    }
  }
});
