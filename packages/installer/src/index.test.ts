import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAgentInstallGuide, buildDshInstallPlan, parseHealthOutput, runHealthCheck } from './index.ts';

test('安装计划（Windows）：从 npm 安装真实 DSH 包，健康检查 dsh --version', () => {
  const plan = buildDshInstallPlan({
    platform: 'windows',
    serverUrl: 'https://www.daxe.online/',
    deviceName: "O'Brien 的 PC",
    installDir: '%USERPROFILE%\\.dsh',
  });
  assert.equal(plan.commands[0], 'node --version');
  assert.ok(plan.commands[1]?.includes('npm install -g @deepseek-ai/dsh@'));
  assert.equal(plan.commands[2], 'dsh --version');
  assert.equal(plan.healthcheck, 'dsh --version');
  assert.equal(plan.rollback.length, 2);
  assert.ok(plan.rollback[0]?.includes('npm uninstall -g @deepseek-ai/dsh'));
});

test('安装计划（posix）：同一真实包；非法 serverUrl/空设备名报错', () => {
  const plan = buildDshInstallPlan({ platform: 'posix', serverUrl: 'http://43.142.98.233:8080', deviceName: 'dev-1' });
  assert.ok(plan.commands.some((line) => line.includes('npm install -g @deepseek-ai/dsh@')));
  assert.equal(plan.healthcheck, 'dsh --version');
  assert.ok(plan.rollback[1]?.includes('rm -rf'));
  assert.throws(() => buildDshInstallPlan({ platform: 'posix', serverUrl: 'ftp://x', deviceName: 'd' }));
  assert.throws(() => buildDshInstallPlan({ platform: 'posix', serverUrl: 'http://x', deviceName: '  ' }));
});

test('parseHealthOutput：`dsh --version` 文本与 JSON 两种输出', () => {
  const text = parseHealthOutput('0.2.2-rc.5\n');
  assert.equal(text.ok, true);
  assert.equal(text.version, '0.2.2-rc.5');

  const json = parseHealthOutput('{"ok":true,"version":"1.0.0","agents":["dsh","codex"]}');
  assert.deepEqual(json, { ok: true, version: '1.0.0', agents: ['dsh', 'codex'] });

  const bad = parseHealthOutput('not-a-version');
  assert.equal(bad.ok, false);
});

test('runHealthCheck：执行 dsh --version；超时与失败降级', async () => {
  const ok = await runHealthCheck(async (command, args) => {
    assert.equal(command, 'dsh');
    assert.deepEqual(args, ['--version']);
    return { stdout: '0.2.2-rc.5' };
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.version, '0.2.2-rc.5');

  const timeout = await runHealthCheck(() => new Promise(() => undefined), 20);
  assert.equal(timeout.ok, false);
  assert.match(timeout.error ?? '', /超过 20ms/);

  const fail = await runHealthCheck(async () => {
    throw new Error('spawn dsh ENOENT');
  });
  assert.equal(fail.ok, false);
  assert.match(fail.error ?? '', /ENOENT/);
});

test('buildAgentInstallGuide：返回 DSH / Codex / AntiGravity 安装指引', () => {
  const dsh = buildAgentInstallGuide('dsh');
  assert.ok(dsh);
  assert.equal(dsh.platformId, 'deepseek-harness');
  assert.equal(dsh.healthcheck, 'dsh --version');

  const agy = buildAgentInstallGuide('antigravity');
  assert.ok(agy);
  assert.equal(agy.platformId, 'anti-gravity');
  assert.equal(agy.healthcheck, 'agy --version');

  assert.equal(buildAgentInstallGuide('unknown-platform'), null);
});