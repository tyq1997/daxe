import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { loadOrCreateMasterKey, maskSecret, redactSecrets } from './crypto.ts';
import { SecretVault, SecretVaultError } from './vault.ts';

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-secrets-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('密钥只存密文：数据库/接口无明文，masked 只留末四位', (t) => {
  const dir = tempDir(t);
  const handle = openDatabase(join(dir, 'daex.db'));
  try {
    migrateDatabase(handle);
    const vault = new SecretVault(handle, { masterKeyPath: join(dir, 'master.key') });
    const secret = 'sk-test-1234cdef';
    const view = vault.create({ provider: 'deepseek', label: 'prod', secret });

    assert.equal(view.masked, 'sk-...cdef');
    assert.equal(view.last4, 'cdef');
    assert.equal(JSON.stringify(view).includes(secret), false);
    assert.equal('ciphertext' in view, false);

    const raw = handle.sqlite.prepare('SELECT * FROM keys').all();
    assert.equal(JSON.stringify(raw).includes(secret), false);
    assert.equal((raw[0] as { ciphertext: string }).ciphertext === secret, false);
    assert.equal(vault.resolve(view.id), secret);

    // 轮换后旧值不可再用，版本递增。
    const rotated = vault.rotate(view.id, 'sk-test-fedc4321');
    assert.equal(rotated.version, 2);
    assert.equal(rotated.masked, 'sk-...4321');
    assert.equal(vault.resolve(view.id), 'sk-test-fedc4321');

    const audits = handle.sqlite
      .prepare("SELECT kind FROM activities WHERE actor_id = 'secret-vault' ORDER BY rowid")
      .all()
      .map((row) => (row as { kind: string }).kind);
    assert.deepEqual(audits, ['secret.created', 'secret.rotated']);
  } finally {
    closeDatabase(handle);
  }
});

test('删除后网关解密返回 key_missing，且审计不含明文', (t) => {
  const dir = tempDir(t);
  const handle = openDatabase(join(dir, 'daex.db'));
  try {
    migrateDatabase(handle);
    const vault = new SecretVault(handle, { masterKeyPath: join(dir, 'master.key') });
    const secret = 'sk-test-delete9999';
    const view = vault.create({ provider: 'openai', label: 'temp', secret });
    vault.remove(view.id);

    assert.equal(vault.exists(view.id), false);
    assert.throws(
      () => vault.resolve(view.id),
      (error: unknown) => error instanceof SecretVaultError && error.code === 'key_missing',
    );
    const audit = handle.sqlite
      .prepare("SELECT metadata FROM activities WHERE kind = 'secret.deleted'")
      .get() as { metadata: string };
    assert.equal(audit.metadata.includes(secret), false);
    assert.equal(JSON.stringify(vault.list()).includes(secret), false);
  } finally {
    closeDatabase(handle);
  }
});

test('主密钥文件 0600，重复加载稳定；日志脱敏替换 key', (t) => {
  const dir = tempDir(t);
  const path = join(dir, 'master.key');
  const first = loadOrCreateMasterKey(path);
  const second = loadOrCreateMasterKey(path);
  assert.equal(first.equals(second), true);
  assert.equal(first.length, 32);
  if (process.platform !== 'win32') {
    assert.equal(statSync(path).mode & 0o777, 0o600);
  }
  assert.equal(readFileSync(path, 'utf8').trim().length, 64);

  const secret = 'sk-test-abcdefghij';
  const text = redactSecrets(`Authorization: Bearer ${secret} api_key=${secret}`);
  assert.equal(text.includes(secret), false);
  assert.equal(text.includes('***'), true);
  assert.equal(maskSecret(secret), 'sk-...ghij');
});

test('pino 实际输出与错误日志都已脱敏（不是只测工具函数）', async () => {
  const chunks: string[] = [];
  const app = buildApp({
    env: { DAEX_ALLOW_NO_AUTH: '1', LOG_LEVEL: 'info' },
    loggerStream: { write: (message: string) => chunks.push(message) },
  });
  const secret = 'sk-test-log123456';
  app.get('/_test/log-secret', async () => {
    throw new Error(`boom ${secret}`);
  });
  app.log.info({ secret, apiKey: secret }, 'probe');
  const response = await app.inject({ method: 'GET', url: '/_test/log-secret' });
  assert.equal(response.statusCode, 500);
  await app.close();

  const output = chunks.join('');
  assert.equal(output.includes(secret), false);
  assert.equal(output.includes('sk-***'), true);
  assert.equal(output.includes('[REDACTED]'), true);
});

test('HTTP：创建/列表/删除均不返回明文或 ciphertext', async (t) => {
  // 不能先用 tempDir(t)：Node 的 after 钩子按注册顺序执行，会先删目录再 close DB，
  // Windows 上直接 EPERM；这里把 close 与 rm 放进同一个 after，保证先关后删。
  const dir = mkdtempSync(join(tmpdir(), 'daex-secrets-http-'));
  const app = buildApp({
    env: {
      DAEX_ALLOW_NO_AUTH: '1',
      LOG_LEVEL: 'silent',
      DAEX_DB_PATH: join(dir, 'http.db'),
      DAEX_MASTER_KEY_PATH: join(dir, 'http-master.key'),
    },
  });
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const secret = 'sk-test-http7890';
  const created = await app.inject({
    method: 'POST',
    url: '/api/keys',
    payload: { provider: 'deepseek', label: 'http', secret },
  });
  assert.equal(created.statusCode, 201);
  const body = created.json();
  assert.equal(body.masked, 'sk-...7890');
  assert.equal(JSON.stringify(body).includes(secret), false);
  assert.equal(JSON.stringify(body).includes('ciphertext'), false);

  const list = await app.inject({ method: 'GET', url: '/api/keys?provider=deepseek' });
  assert.equal(list.statusCode, 200);
  assert.equal(JSON.stringify(list.json()).includes(secret), false);

  const removed = await app.inject({ method: 'DELETE', url: `/api/keys/${body.id}` });
  assert.equal(removed.statusCode, 204);
  const missing = await app.inject({ method: 'GET', url: `/api/keys/${body.id}` });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().error.code, 'key_missing');
});

test('Windows：ACL 不可用时开发模式降级、生产 fail-closed', (t) => {
  if (process.platform !== 'win32') {
    t.skip('仅 Windows 需要 ACL 分支');
    return;
  }
  const dir = tempDir(t);
  const savedPath = process.env['PATH'];
  const savedNodeEnv = process.env['NODE_ENV'];

  try {
    // 让 icacls 找不到：清空 PATH
    process.env['PATH'] = '';
    delete process.env['NODE_ENV'];

    const devPath = join(dir, 'dev', 'master.key');
    assert.doesNotThrow(() => loadOrCreateMasterKey(devPath), '开发模式不应因 ACL 失败而阻塞');
    assert.equal(readFileSync(devPath, 'utf8').trim().length, 64);

    // 生产：同样环境必须 fail-closed
    process.env['NODE_ENV'] = 'production';
    const prodPath = join(dir, 'prod', 'master.key');
    assert.throws(() => loadOrCreateMasterKey(prodPath), /MASTER_KEY_ACL_FAILED/);
  } finally {
    if (savedPath === undefined) delete process.env['PATH'];
    else process.env['PATH'] = savedPath;
    if (savedNodeEnv === undefined) delete process.env['NODE_ENV'];
    else process.env['NODE_ENV'] = savedNodeEnv;
  }
});
