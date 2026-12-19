import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { AuthConfigError, resolveAuthSecrets } from './config.ts';
import { signToken, verifyToken } from './tokens.ts';

const STRONG = '0123456789abcdef0123456789abcdef';

test('生产缺失 DAEX_AUTH_SECRET → fail-closed', () => {
  assert.throws(() => resolveAuthSecrets({ NODE_ENV: 'production' }), AuthConfigError);
  assert.throws(() => resolveAuthSecrets({ NODE_ENV: 'production' }), /DAEX_AUTH_SECRET/);
});

test('显式弱 secret（<32 字节）→ 失败；32 字节通过', () => {
  assert.throws(() => resolveAuthSecrets({ DAEX_AUTH_SECRET: 'short' }), /至少 32 字节/);
  const ok = resolveAuthSecrets({ DAEX_AUTH_SECRET: STRONG });
  assert.equal(ok.current, STRONG);
  assert.equal(ok.ephemeral, false);
});

test('开发未配置 → 进程级随机（不可预测、每次不同）', () => {
  const a = resolveAuthSecrets({});
  const b = resolveAuthSecrets({});
  assert.equal(a.ephemeral, true);
  assert.equal(a.current.length, 64);
  assert.notEqual(a.current, b.current);
});

test('轮换：previous 可验旧 token，当前密钥签发', () => {
  const oldSecret = 'old-secret-0123456789abcdef012345';
  const resolved = resolveAuthSecrets({
    DAEX_AUTH_SECRET: STRONG,
    DAEX_AUTH_SECRET_PREVIOUS: oldSecret,
  });
  assert.deepEqual(resolved.previous, [oldSecret]);

  const oldToken = signToken(
    { userId: 'u1', sessionId: 's1', type: 'access', ttlSeconds: 60 },
    oldSecret,
  );
  assert.equal(verifyToken(oldToken, [resolved.current, ...resolved.previous], 'access').sub, 'u1');
  assert.throws(() => verifyToken(oldToken, resolved.current, 'access'), /签名不匹配/);

  const newToken = signToken(
    { userId: 'u1', sessionId: 's1', type: 'access', ttlSeconds: 60 },
    resolved.current,
  );
  assert.equal(verifyToken(newToken, resolved.current, 'access').sub, 'u1');
});

test('轮换：只配 previous 不配 current → 失败', () => {
  assert.throws(
    () => resolveAuthSecrets({ DAEX_AUTH_SECRET_PREVIOUS: 'old-secret-0123456789abcdef012345' }),
    /缺少 DAEX_AUTH_SECRET/,
  );
});

test('aud 不匹配的 token 被拒绝（手工签名）', () => {
  const payload = Buffer.from(
    JSON.stringify({
      sub: 'u1',
      sid: 's1',
      jti: 'j1',
      typ: 'access',
      iss: 'daex',
      aud: 'evil',
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 60,
    }),
  ).toString('base64url');
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const sig = createHmac('sha256', STRONG).update(`${header}.${payload}`).digest('base64url');
  assert.throws(() => verifyToken(`${header}.${payload}.${sig}`, STRONG, 'access'), /受众不匹配/);
});