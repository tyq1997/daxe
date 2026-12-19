import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { waitForInstallation } from './installation.ts';
import { startServer } from './server-process.ts';

function installation(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'daxe-install-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return { root, marker: join(root, '.daxe-installing') };
}

test('更新中打开桌面端，等依赖复制完成后一次启动成功', async (t) => {
  const { root, marker } = installation(t);
  writeFileSync(marker, '');
  const entry = join(root, 'server.mjs');
  writeFileSync(entry, [
    "import 'fastify'; import 'zod';",
    "import { createServer } from 'node:http';",
    "createServer((_, res) => res.end(JSON.stringify({ ok: true, ready: true }))).listen(Number(process.env.PORT), '127.0.0.1');",
  ].join('\n'));
  let waits = 0;
  let released = false;
  const ready = waitForInstallation(root, () => waits++).then(() => { released = true; });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(released, false);
  assert.equal(waits, 1);
  for (const name of ['fastify', 'zod']) {
    const dir = join(root, 'node_modules', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'index.js'), '');
  }
  unlinkSync(marker);
  await ready;
  const server = await startServer({ entry, dbPath: join(root, 'db') });
  await server.stop();
  assert.equal(waits, 1);
});

test('没有安装标记时立即继续，安装未完成时限时退出', async (t) => {
  const { root, marker } = installation(t);
  await waitForInstallation(root, () => assert.fail('不应等待'), 0);
  writeFileSync(marker, '');
  await assert.rejects(waitForInstallation(root, () => {}, 5), /尚未完成文件复制/);
});
