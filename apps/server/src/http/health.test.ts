import assert from 'node:assert/strict';
import Fastify from 'fastify';
import test from 'node:test';
import { registerHealthRoutes } from './health.ts';

test('TAN-11001：/ready 在关键依赖不可用时返回 503', async () => {
  const app = Fastify();
  registerHealthRoutes(app, {
    check: () => { throw new Error('DB_NOT_READY'); },
  });
  try {
    const response = await app.inject({ method: 'GET', url: '/ready' });
    assert.equal(response.statusCode, 503);
    assert.equal(response.json().ready, false);
    assert.equal(response.json().error.code, 'NOT_READY');
  } finally {
    await app.close();
  }
});
