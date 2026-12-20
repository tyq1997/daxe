import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AgentService } from './service.ts';

function tempDb(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-dsh-profile-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // Windows 上 SQLite WAL 句柄可能短暂占用目录。
    }
  });
  const path = join(dir, 'daex.db');
  const handle = openDatabase(path);
  migrateDatabase(handle);
  closeDatabase(handle);
  return path;
}

test('TAN-11036/11064：DSH 档案给出真实启动参数、原生 MCP patch 与调度前置条件', (t) => {
  const handle = openDatabase(tempDb(t));
  try {
    const service = new AgentService(handle);
    const agent = service.create({
      name: 'DSH 本地',
      platformId: 'deepseek-harness',
      command: 'dsh.cmd',
      cwd: 'C:/work/daex',
      // 历史错误配置 + 新参数：旧参数必须被丢弃
      args: [
        '--headless',
        '--json',
        '--prompt',
        '旧任务',
        '--permission-mode',
        'read-only',
        '--patch',
        'C:/mcp.yml',
      ],
    });

    const profile = service.dshProfile(agent.id, 'http://127.0.0.1:5181/');
    assert.equal(profile.platformId, 'deepseek-harness');
    assert.equal(profile.supported, true);
    assert.equal(profile.launch.promptVia, 'stdin');
    assert.equal(profile.launch.cwd, 'C:/work/daex');
    assert.deepEqual(profile.launch.args, [
      '--patch',
      'C:/mcp.yml',
      '--profile',
      'headless',
      '--json',
      '--permission-mode',
      'read-only',
      '-',
    ]);
    assert.ok(!profile.launch.args.includes('--headless'));
    assert.ok(!profile.launch.args.includes('--prompt'));
    assert.deepEqual(profile.launch.rejected, ['--headless', '--prompt <omitted>']);

    const native = profile.mcp.options.find((item) => item.mode === 'native')!;
    assert.equal(native.endpoint, 'http://127.0.0.1:5181/api/mcp');
    assert.match(native.patch, /^- insert:\n/);
    assert.match(native.patch, /@deepseek-ai\/dsh-mcp-client/);
    assert.match(native.patch, /DAEX_MCP_TOKEN/);
    const bridge = profile.mcp.options.find((item) => item.mode === 'bridge')!;
    assert.match(bridge.patch, /DAEX_AGENT_TOKEN/);
    assert.equal(bridge.available, false, '未绑定团队时 Worker 通道不可用');

    assert.equal(profile.team.canBeDispatcher, false);
    assert.match(profile.team.dispatcherReason, /团队/);
    assert.ok(profile.unsupported.some((item) => item.includes('--cwd')));
    assert.ok(profile.facts.some((fact) => fact.key === 'cli.version' && fact.verified));
    assert.ok(profile.facts.some((fact) => fact.key === 'model.call' && fact.verified));
    assert.ok(profile.facts.some((fact) => fact.key === 'approval.headless' && fact.verified));

    // 绑定团队后调度前置条件满足；不写死 Daxe Memory 已验证。
    service.setTeamSharing(agent.id, 'team-1');
    const bound = service.dshProfile(agent.id, 'http://127.0.0.1:5181');
    assert.equal(bound.team.canBeDispatcher, true);
    assert.equal(bound.team.memoryConfigured, false);
  } finally {
    closeDatabase(handle);
  }
});
