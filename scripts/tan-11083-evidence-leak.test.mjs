/**
 * TAN-11083 返修回归：第二个平台配置失败时，明文令牌不得进入任何输出通道。
 *
 * 运行：
 *   node --test --test-concurrency=1 --test-force-exit scripts/tan-11083-evidence-leak.test.mjs
 *
 * 手段：给验收脚本注入一个合成 canary（不是真实凭据），模拟 workbuddy 配置把明文
 * 令牌写进配置正文，从而触发断言失败。然后检查三条通道：
 *   1. 落盘证据 JSON（即使失败，finally 仍会写盘）；
 *   2. 错误摘要（stderr）；
 *   3. 标准输出（stdout）。
 * 三者都不能出现 canary；证据里的 configGenerator 只能有白名单字段。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'tan-11083-dsh-mcp-e2e.mjs');

test('second-platform config failure does not leak a plaintext token', { timeout: 180_000 }, () => {
  const canary = `TAN11083-SYNTHETIC-CANARY-${randomBytes(8).toString('hex')}`;
  const dir = mkdtempSync(join(tmpdir(), 'tan11083-leak-'));
  const keyPath = join(dir, 'synthetic-key.txt');
  const evidencePath = join(dir, 'evidence.json');
  // 仅占位：该失败路径在连接创建阶段就结束，不会启动真实模型调用。
  writeFileSync(keyPath, 'synthetic-key-not-a-real-credential', 'utf8');
  try {
    const result = spawnSync(process.execPath, [script], {
      cwd: dirname(here),
      env: {
        ...process.env,
        DAEX_TAN11083_KEY_PATH: keyPath,
        DAEX_TAN11083_EVIDENCE_OUT: evidencePath,
        DAEX_TAN11083_INJECT_CANARY: canary,
        DAEX_TAN11083_TIMEOUT_MS: '10000',
      },
      encoding: 'utf8',
      timeout: 150_000,
    });

    const stdout = result.stdout ?? '';
    const stderr = result.stderr ?? '';
    const evidenceJson = readFileSync(evidencePath, 'utf8');

    assert.equal(result.status, 1, '失败路径必须以非零退出码结束');
    assert.ok(!evidenceJson.includes(canary), '落盘证据 JSON 不得包含 canary');
    assert.ok(!stderr.includes(canary), '错误摘要 stderr 不得包含 canary');
    assert.ok(!stdout.includes(canary), '标准输出 stdout 不得包含 canary');

    const evidence = JSON.parse(evidenceJson);
    assert.equal(evidence.result, 'FAIL', '必须真实走到失败分支');
    assert.ok(evidence.error && evidence.error.includes('[REDACTED]'),
      '错误摘要应经过脱敏筛选');

    const allowedKeys = [
      'endpoint', 'format', 'configPath', 'scopes', 'teamIds', 'tokenInConfig', 'contentPreview',
    ];
    for (const [platformId, config] of Object.entries(evidence.configGenerator)) {
      assert.deepEqual(Object.keys(config).sort(), [...allowedKeys].sort(),
        `${platformId} 配置证据只能有白名单字段`);
      assert.ok(!JSON.stringify(config).includes(canary), `${platformId} 配置证据不得含 canary`);
      assert.ok(!('token' in config) && !('patch' in config), `${platformId} 证据不得含 token/patch`);
    }
    assert.equal(evidence.configGenerator['workbuddy']?.tokenInConfig, true,
      '第二个平台应确实触发明文令牌断言');
    assert.ok(evidence.configGenerator['workbuddy']?.contentPreview.includes('[REDACTED]'),
      '配置正文预览应经过脱敏筛选');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
