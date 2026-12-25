import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  isWithinRoot,
  redactSecrets,
  resolveWithinRoot,
  runSafe,
  safeCommandSpec,
  securityHeaders,
  SecurityError,
  verifyRequestOrigin,
} from './security.ts';

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-sec-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* Windows 句柄未释放时忽略 */
    }
  });
  return dir;
}

test('参数数组 + shell:false：`; rm -rf` 只作为字面参数，不会执行', (t) => {
  const dir = tempDir(t);
  const sentinel = join(dir, 'sentinel.txt');
  writeFileSync(sentinel, 'keep-me');
  const outFile = join(dir, 'out.txt');
  const payload = `; rm -rf ${dir}`;

  const spec = safeCommandSpec(process.execPath, [
    '-e',
    'require("node:fs").writeFileSync(process.argv[1], process.argv[2])',
    outFile,
    payload,
  ]);
  assert.equal(spec.shell, false, '绝不能经 shell 启动');

  const result = runSafe(process.execPath, spec.args, { timeoutMs: 15_000, stdio: 'ignore' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(outFile, 'utf8'), payload, '参数必须原样传给子进程');
  assert.equal(readFileSync(sentinel, 'utf8'), 'keep-me', '目录未被删除');
  assert.ok(isWithinRoot(dir, sentinel));
});

test('控制字符被拒绝（NUL/换行会截断 argv）', () => {
  assert.throws(() => safeCommandSpec('echo', ['a\nb']), SecurityError);
  assert.throws(() => safeCommandSpec('echo', ['a\0b']), SecurityError);
  assert.throws(() => safeCommandSpec('  '), SecurityError);
});

test('路径边界：.. 逃逸/绝对路径越界被拒，子路径允许', (t) => {
  const root = tempDir(t);
  const inside = join(root, 'sub', 'file.md');
  assert.equal(resolveWithinRoot(root, 'sub/file.md'), inside);
  assert.ok(isWithinRoot(root, 'a/b/c.txt'));
  assert.throws(() => resolveWithinRoot(root, '../outside.txt'), /路径越界/);
  assert.throws(() => resolveWithinRoot(root, join(root, '..', 'outside.txt')), /路径越界/);
  assert.throws(() => resolveWithinRoot(root, process.platform === 'win32' ? 'C:\\Windows\\system32' : '/etc/passwd'), /路径越界/);
  assert.throws(() => resolveWithinRoot(root, ''), /路径不能为空/);
});

test('CSRF/Origin 校验：跨站写请求拒绝，同源/无 Origin 放行', () => {
  assert.equal(verifyRequestOrigin({ method: 'POST', origin: 'https://evil.test', host: 'daex.test' }), false);
  assert.equal(verifyRequestOrigin({ method: 'POST', origin: 'http://127.0.0.1:5180', host: '127.0.0.1:5180' }), true);
  assert.equal(verifyRequestOrigin({ method: 'POST', secFetchSite: 'cross-site', origin: 'http://127.0.0.1:5180', host: '127.0.0.1:5180' }), false);
  assert.equal(verifyRequestOrigin({ method: 'POST' }), true, '非浏览器客户端无 Origin，由 token 鉴权');
  assert.equal(verifyRequestOrigin({ method: 'GET', origin: 'https://evil.test', host: 'daex.test' }), true);
  assert.equal(
    verifyRequestOrigin({ method: 'POST', origin: 'http://localhost:5180', host: '127.0.0.1:5181' }, ['http://localhost:5180']),
    true,
  );
});

test('安全响应头：CSP 禁止内联脚本/iframe，X-Frame-Options=DENY', () => {
  const headers = securityHeaders();
  assert.match(headers['content-security-policy'] ?? '', /default-src 'self'/);
  assert.match(headers['content-security-policy'] ?? '', /frame-ancestors 'none'/);
  assert.match(headers['content-security-policy'] ?? '', /object-src 'none'/);
  assert.match(headers['content-security-policy'] ?? '', /media-src 'self' blob: https:/);
  assert.match(headers['content-security-policy'] ?? '', /frame-src 'self' http:\/\/127\.0\.0\.1:\* http:\/\/localhost:\*/);
  assert.equal(headers['x-frame-options'], 'DENY');
  assert.equal(headers['x-content-type-options'], 'nosniff');
});

test('日志脱敏：sk-*/Bearer/x-daex-token/API key 都被打码', () => {
  const redacted = redactSecrets(
    'key=sk-abcdef1234567890 Authorization: Bearer abcdefghijklmnop x-daex-token: supersecret apiKey="deadbeef"',
  );
  assert.ok(!redacted.includes('sk-abcdef1234567890'));
  assert.ok(!redacted.includes('abcdefghijklmnop'));
  assert.ok(!redacted.includes('supersecret'));
  assert.ok(!redacted.includes('deadbeef'));
  assert.match(redacted, /sk-…/);
});
