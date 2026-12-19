import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { readDshProfileEvidence } from './mcp-dsh-profile.ts';

function fixture(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-dsh-profile-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const profile = join(dir, 'profiles', 'desktop');
  mkdirSync(profile, { recursive: true });
  writeFileSync(
    join(profile, 'package.json'),
    JSON.stringify({
      name: 'dsh-profile-desktop',
      dependencies: {
        '@honcho-ai/dsh-honcho': '0.1.4',
        '@local/workbuddy-dispatch': 'link:D:/plugins/workbuddy-dispatch',
      },
      dsh: {
        profile: {
          bundles: [
            '@deepseek-ai/dsh-base',
            '@deepseek-ai/dsh-web-app',
            '@local/workbuddy-dispatch',
          ],
        },
      },
    }),
  );
  writeFileSync(
    join(profile, 'cordis.patch.yml'),
    [
      '- id: ui-settings',
      '  name: "@deepseek-ai/dsh-client-ui-settings"',
      '  config:',
      '    enabled: true',
      '- insert:',
      '    - id: feishu-bridge',
      "      name: 'file:///D:/dsh/plugins/dsh-feishu/lib/index.js?v=33'",
      '    - id: daxe-mcp',
      '      name: "@deepseek-ai/dsh-mcp-client"',
      '      config:',
      '        serverName: daxe',
      '        transport: streamable-http',
      '        url: "http://127.0.0.1:5181/api/mcp"',
      '        headers:',
      '          Authorization: "Bearer daxe_mcp_fixture_secret"',
      '# BEGIN Daxe MCP (managed)',
      '- insert:',
      '    - id: daxe-mcp',
      '      name: "@deepseek-ai/dsh-mcp-client"',
      '      config:',
      '        serverName: daxe',
      '        transport: streamable-http',
      '        url: "http://127.0.0.1:5181/api/mcp"',
      '        headers:',
      '          Authorization: "Bearer daxe_mcp_fixture_secret"',
      '# END Daxe MCP (managed)',
      '',
    ].join('\n'),
  );
  return dir;
}

test('TAN-11172：只读识别 DSH profile 的 bundle、外部插件、版本与 Daxe MCP 入口', (t) => {
  const home = fixture(t);
  const evidence = readDshProfileEvidence({ env: { DSH_HOME: home }, profile: 'desktop' });
  assert.equal(evidence.present, true);
  assert.equal(evidence.profile, 'desktop');
  assert.deepEqual(evidence.bundles, [
    '@deepseek-ai/dsh-base',
    '@deepseek-ai/dsh-web-app',
    '@local/workbuddy-dispatch',
  ]);
  assert.equal(evidence.versions['@honcho-ai/dsh-honcho'], null, '未安装的依赖不能编版本');
  assert.ok(
    evidence.externalPlugins.some((item) => item.id === 'feishu-bridge' && item.source === 'file'),
  );
  assert.ok(evidence.externalPlugins.some((item) => item.id === 'daxe-mcp'));
  assert.equal(evidence.daxeMcp.present, true);
  assert.equal(evidence.daxeMcp.managed, true);
  assert.equal(evidence.daxeMcp.serverName, 'daxe');
  assert.equal(evidence.daxeMcp.transport, 'streamable-http');
  assert.equal(evidence.daxeMcp.endpoint, 'http://127.0.0.1:5181/api/mcp');
  assert.equal(evidence.daxeMcp.hasToken, true);
  assert.ok(!JSON.stringify(evidence).includes('fixture_secret'), '只读证据不得回传令牌');
});

test('TAN-11172：profile 缺失时明确告警，不推断 MCP 已可用', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-dsh-empty-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const evidence = readDshProfileEvidence({ env: { DSH_HOME: dir }, profile: 'headless' });
  assert.equal(evidence.present, false);
  assert.equal(evidence.daxeMcp.present, false);
  assert.ok(evidence.warnings.length >= 2);
});
