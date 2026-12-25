import assert from 'node:assert/strict';
import { isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { ConfigError, loadConfig } from './config.ts';
import { resolveDbPath } from './db/client.ts';

test('默认拒绝：无 AUTH_TOKEN 且未显式允许 → ConfigError', () => {
  assert.throws(() => loadConfig({}), ConfigError);
});

test('开发/测试可显式 DAEX_ALLOW_NO_AUTH=1 关闭鉴权', () => {
  const config = loadConfig({ DAEX_ALLOW_NO_AUTH: '1' });
  assert.equal(config.authEnabled, false);
  assert.equal(config.port, 5181);
  assert.equal(config.nodeEnv, 'development');
});

test('生产环境 AUTH_TOKEN 为空 → ConfigError（即使给了 DAEX_ALLOW_NO_AUTH）', () => {
  assert.throws(() => loadConfig({ NODE_ENV: 'production' }), ConfigError);
  assert.throws(
    () => loadConfig({ NODE_ENV: 'production', DAEX_ALLOW_NO_AUTH: '1' }),
    ConfigError,
  );
});

test('AUTH_TOKEN 非空 → 开启鉴权（生产/开发一致）', () => {
  const dev = loadConfig({ AUTH_TOKEN: 'abc123' });
  assert.equal(dev.authEnabled, true);
  assert.equal(dev.authToken, 'abc123');

  const prod = loadConfig({ NODE_ENV: 'production', AUTH_TOKEN: 'prod-token' });
  assert.equal(prod.authEnabled, true);
  assert.equal(prod.nodeEnv, 'production');
});

test('PORT 非法 → ConfigError', () => {
  assert.throws(() => loadConfig({ PORT: 'not-a-port', AUTH_TOKEN: 'x' }), ConfigError);
  assert.throws(() => loadConfig({ PORT: '99999', AUTH_TOKEN: 'x' }), ConfigError);
});

test('LOG_LEVEL 非法 → ConfigError', () => {
  assert.throws(() => loadConfig({ LOG_LEVEL: 'verbose', AUTH_TOKEN: 'x' }), ConfigError);
});

test('周期自动结转：普通启动默认开启，显式 0 关闭；暂停/间隔/生效时间可配置', () => {
  const defaults = loadConfig({ AUTH_TOKEN: 'x' });
  assert.equal(defaults.cycleLoopEnabled, true);
  assert.equal(defaults.cycleLoopPaused, false);
  assert.equal(defaults.cycleLoopTickMs, undefined);
  assert.equal(defaults.cycleLoopEffectiveAt, undefined);

  const configured = loadConfig({
    AUTH_TOKEN: 'x',
    DAEX_CYCLE_LOOP: '0',
    DAEX_CYCLE_LOOP_PAUSED: '1',
    DAEX_CYCLE_LOOP_TICK_MS: '2500',
    DAEX_CYCLE_LOOP_EFFECTIVE_AT: '2026-12-03T00:00:00.000Z',
  });
  assert.equal(configured.cycleLoopEnabled, false);
  assert.equal(configured.cycleLoopPaused, true);
  assert.equal(configured.cycleLoopTickMs, 2500);
  assert.equal(configured.cycleLoopEffectiveAt, '2026-12-03T00:00:00.000Z');
});

test('内置测试团队默认关闭，显式 DAEX_BOOTSTRAP_DEFAULT_TEAM=1 才开启', () => {
  assert.equal(loadConfig({ AUTH_TOKEN: 'x' }).bootstrapDefaultTeam, false);
  assert.equal(
    loadConfig({ AUTH_TOKEN: 'x', DAEX_BOOTSTRAP_DEFAULT_TEAM: '1' }).bootstrapDefaultTeam,
    true,
  );
  assert.equal(
    loadConfig({ AUTH_TOKEN: 'x', DAEX_BOOTSTRAP_DEFAULT_TEAM: '0' }).bootstrapDefaultTeam,
    false,
  );
});

test('dbPath 始终与 resolveDbPath 一致且为绝对路径，避免不同 cwd 分库', () => {
  const defaultCfg = loadConfig({ AUTH_TOKEN: 'x' });
  assert.equal(isAbsolute(defaultCfg.dbPath), true);
  assert.equal(defaultCfg.dbPath, resolveDbPath({ AUTH_TOKEN: 'x' }));

  const custom = join(tmpdir(), 'daex-custom-config.db');
  const daexCfg = loadConfig({ AUTH_TOKEN: 'x', DAEX_DB_PATH: custom });
  assert.equal(daexCfg.dbPath, resolveDbPath({ DAEX_DB_PATH: custom }));

  const dbPathCfg = loadConfig({ AUTH_TOKEN: 'x', DB_PATH: custom });
  assert.equal(dbPathCfg.dbPath, resolveDbPath({ DB_PATH: custom }));
});
