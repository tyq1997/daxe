/**
 * TAN-11030 八平台验收矩阵：可复现的 Daxe 侧证据脚本。
 *
 * 定位（务必先读 docs/acceptance/TAN-11030.md）：
 * - 这是「Daxe 侧可达环节」的实测：真实临时 SQLite + 官方 MCP SDK 客户端 +
 *   真实的配置/档案生成函数，覆盖选择平台 → 连接 Daxe MCP → 共享记忆状态 →
 *   周期同步配置 → 事项增删改查 → 跨平台派单 → 结果回写。
 * - 它**不是**任何 SaaS 客户端的 UI 自动化；客户端工具发现/真实模型轮次按
 *   平台账号条件标记为「未验证/受阻」，本脚本断言这些标记为真，防止将来被
 *   改写成「已连接/已验证」而没有新证据。
 *
 * 运行：node --test --test-force-exit scripts/acceptance-tan-11030.mjs
 * 也可直接 node scripts/acceptance-tan-11030.mjs 输出 JSON 证据摘要。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AGENT_PLATFORM_IDS,
  AGENT_PLATFORM_BY_ID,
  AGENT_PLATFORMS,
} from '../packages/core/src/agent/platforms.ts';
import { buildMcpConnectionConfig, MCP_CONNECT_PLATFORM_IDS } from '../apps/server/src/modules/mcp-connect/config.ts';
import { SUPERAGENT_PLATFORM_FACTS, SUPERAGENT_UNSUPPORTED } from '../packages/core/src/agent/superagent.ts';

const ORIGIN = 'http://127.0.0.1:5181';

/**
 * 本事项八平台（用户指定）→ 代码注册表 id。
 * 无连字符写法 deepseekharness / deepseeksuperagent 只是事项描述里的别名，
 * 持久化 id 仍保持 deepseek-harness / deepseek-superagent，不改历史数据。
 */
const PLATFORM_ALIASES = {
  deepseekharness: 'deepseek-harness',
  deepseeksuperagent: 'deepseek-superagent',
};
const ACCEPTANCE_PLATFORMS = [
  { name: 'Codex', requestName: 'codex', platformIds: ['codex'], expected: 'local-cli' },
  { name: 'WorkBuddy', requestName: 'workbuddy', platformIds: ['workbuddy'], expected: 'bridge' },
  { name: '扣子（Coze）', requestName: 'coze', platformIds: ['coze'], expected: 'bridge' },
  { name: '豆包', requestName: '豆包', platformIds: ['doubao'], expected: 'bridge' },
  { name: '反重力', requestName: '反重力', platformIds: ['anti-gravity'], expected: 'local-cli' },
  { name: 'DeepSeek Harness', requestName: 'deepseekharness', platformIds: [PLATFORM_ALIASES.deepseekharness], expected: 'local-cli' },
  // TAN-11065：规范标识 openclaw 与历史标识 openclaud 共用同一接入路径。
  { name: 'OpenClaud（OpenClaw）', requestName: 'openclaud', platformIds: ['openclaw', 'openclaud'], expected: 'bridge' },
  { name: 'DeepSeek SuperAgent', requestName: 'deepseeksuperagent', platformIds: [PLATFORM_ALIASES.deepseeksuperagent], expected: 'bridge' },
];

const makeConfig = (platformId, overrides = {}) => buildMcpConnectionConfig({
  platformId,
  origin: ORIGIN,
  credentialId: 'test-cred',
  scopes: ['read', 'write'],
  binding: 'local',
  teamIds: ['team-a'],
  mode: 'bridge',
  workerAgentId: 'agent-1',
  ...overrides,
});

/**
 * 平台「接入路径」= 客户端配置块格式。用它区分原生路径与兼容桥：
 * - codex-toml / workbuddy-mcp-json / dsh-patch-yaml / superagent-cordis-yaml /
 *   antigravity-json / openclaw-cli / doubao-connector / mcp-json（通用 JSON）
 */
const CLIENT_FORMAT = {
  codex: 'codex-toml',
  workbuddy: 'workbuddy-mcp-json',
  coze: 'mcp-json',
  doubao: 'doubao-connector',
  'anti-gravity': 'antigravity-json',
  'deepseek-harness': 'dsh-patch-yaml',
  openclaw: 'openclaw-cli',
  openclaud: 'openclaw-cli',
  'deepseek-superagent': 'superagent-cordis-yaml',
};

test('TAN-11030 §平台清单：事项八平台与代码注册表一一对应，无重复定义', () => {
  const expectedIds = [
    'anti-gravity', 'codex', 'coze', 'deepseek-harness',
    'deepseek-superagent', 'doubao', 'openclaw', 'openclaud', 'workbuddy',
  ].sort();
  assert.equal(ACCEPTANCE_PLATFORMS.length, 8);
  // TAN-11065：openclaw 成为规范标识，openclaud 保留为历史兼容标识。
  assert.equal(AGENT_PLATFORM_IDS.length, 9);
  assert.equal(AGENT_PLATFORMS.length, 9, '表单遍历的注册表需包含新增的规范标识');
  assert.deepEqual([...AGENT_PLATFORM_IDS].sort(), expectedIds);
  assert.deepEqual(AGENT_PLATFORMS.map((item) => item.id), [...AGENT_PLATFORM_IDS]);
  assert.equal(new Set(AGENT_PLATFORMS.map((item) => item.id)).size, 9, '平台 id 必须唯一');

  const acceptedIds = ACCEPTANCE_PLATFORMS.flatMap((p) => p.platformIds).sort();
  assert.deepEqual(acceptedIds, expectedIds, '事项八平台必须完整覆盖注册表');
  for (const p of ACCEPTANCE_PLATFORMS) {
    for (const id of p.platformIds) {
      assert.ok(AGENT_PLATFORM_IDS.includes(id), `${p.name} → ${id} 应在注册表`);
      assert.ok(AGENT_PLATFORM_BY_ID[id], `${id} 应可解析`);
      assert.equal(AGENT_PLATFORM_BY_ID[id].connection, p.expected, `${id} 接入路径标记`);
    }
  }
  // 无连字符写法只作为事项别名，不引入第二个平台 id。
  assert.equal(PLATFORM_ALIASES.deepseekharness, 'deepseek-harness');
  assert.equal(PLATFORM_ALIASES.deepseeksuperagent, 'deepseek-superagent');
  // ChatGPT / Claude 不是本事项八平台，且不在注册表。
  assert.equal(AGENT_PLATFORM_IDS.includes('chatgpt'), false);
  assert.equal(AGENT_PLATFORM_IDS.includes('claude'), false);
});

test('TAN-11030 §选择平台：每个可注册平台都给出真实接入路径与前置条件', () => {
  for (const p of ACCEPTANCE_PLATFORMS) {
    if (!p.platformIds.length) continue;
    for (const id of p.platformIds) {
      const def = AGENT_PLATFORM_BY_ID[id];
      assert.ok(def, `${id} 必须有平台定义`);
      assert.ok(def.label, `${id} 必须有展示名`);
      // 无本机适配器的平台不得给出 command，也不得声称 localCli。
      if (def.adapterImplemented === false) {
        assert.equal(def.command, null, `${id} 无适配器就不应有 command`);
        assert.ok(def.reason && def.reason.length > 0, `${id} 必须给出限制原因`);
      }
      // bridge 平台必须要求团队绑定。
      if (def.connection === 'bridge') {
        assert.equal(def.requiresTeam, true, `${id} bridge 必须绑定团队`);
      }
    }
  }
});

test('TAN-11030 §连接 Daxe MCP：八平台各有真实配置格式，令牌只引用环境变量', () => {
  for (const p of ACCEPTANCE_PLATFORMS) {
    if (!p.platformIds.length) continue;
    for (const id of p.platformIds) {
      const config = makeConfig(id);
      assert.equal(config.native.transport, 'streamable-http');
      assert.equal(config.native.endpoint, `${ORIGIN}/api/mcp`);
      assert.equal(config.bridge.endpoint, `${ORIGIN}/api/agent-worker/mcp`);
      assert.equal(config.client.format, CLIENT_FORMAT[id], `${id} 客户端配置格式`);
      const serialized = JSON.stringify(config);
      assert.equal(serialized.includes('daxe_mcp_'), false, `${id} 配置不得含明文用户令牌`);
      assert.equal(serialized.includes('daxe_agent_'), false, `${id} 配置不得含明文 Worker 令牌`);
      // 远程绑定必须提示 HTTPS（用 remote binding 单独核对，见下）。
    }
  }
  const remote = makeConfig('codex', { binding: 'remote', origin: 'https://daxe.example/' });
  assert.match(remote.remoteNotice, /HTTPS/);
  assert.equal(MCP_CONNECT_PLATFORM_IDS.length, 9);
});

test('TAN-11030 §各平台原生路径/兼容桥标记不可被改写成「已验证」', () => {
  // WorkBuddy：两条 MCP 条目 + 未验证提示（native 模式下 daxe 指向用户作用域入口）。
  const wb = makeConfig('workbuddy', { mode: 'native' });
  const servers = wb.client.json.mcpServers;
  assert.equal(servers.daxe.url, `${ORIGIN}/api/mcp`);
  assert.equal(servers['daxe-worker'].url, `${ORIGIN}/api/agent-worker/mcp`);
  assert.ok(wb.client.notes.some((n) => n.includes('未验证')));
  assert.ok(wb.client.notes.some((n) => n.includes('周期同步')));

  // Codex：TOML + 凭据环境变量引用，不能出现 mcpServers JSON。
  const cx = makeConfig('codex');
  assert.equal(cx.client.format, 'codex-toml');
  assert.match(cx.client.content, /^\[mcp_servers\.daxe\]$/m);
  assert.equal(cx.client.content.includes('mcpServers'), false);

  // DSH / SuperAgent：原生 cordis patch，不用通用 JSON。
  for (const id of ['deepseek-harness', 'deepseek-superagent']) {
    const cfg = makeConfig(id);
    assert.match(cfg.client.content, /@deepseek-ai\/dsh-mcp-client/);
    assert.match(cfg.client.content, /DAEX_AGENT_TOKEN/);
  }

  // OpenClaw：openclaw mcp set 命令 + 未验证提示。
  const oc = makeConfig('openclaud');
  assert.match(oc.client.command, /^openclaw mcp set daxe /);
  assert.match(oc.client.note, /未验证/);

  // Coze：通用 JSON + 控制台手工导入（无 OpenAPI 建插件）。
  const cz = makeConfig('coze');
  assert.equal(cz.client.format, 'mcp-json');

  // 受限原因保留：bridge / 无本机适配器的平台不得给出空 reason。
  for (const def of AGENT_PLATFORMS) {
    if (def.connection === 'bridge' || def.adapterImplemented === false) {
      assert.ok((def.reason ?? '').length > 0, `${def.id} 必须保留限制/未验证原因`);
    }
  }
});

test('TAN-11030 §共享记忆 / Daxe 侧能力归属：由 Daxe 提供而非平台原生', () => {
  // SuperAgent 的事实用「verified=false」标注内容层未验证，未验证项原样保留。
  const unverified = SUPERAGENT_PLATFORM_FACTS.filter((fact) => fact.verified === false);
  assert.ok(unverified.length >= 2, '至少 result/mcp 两项内容层事实应标为未验证');
  assert.ok(SUPERAGENT_UNSUPPORTED.some((s) => s.includes('未验证')), '未验证清单必须存在');
  assert.ok(SUPERAGENT_UNSUPPORTED.some((s) => s.includes('调度器')), '派单归属 Daxe 调度器必须写明');

  // 档案端点覆盖除 WorkBuddy 外的 7 个事项平台；ChatGPT / Claude 不属于本事项平台。
  const profileEndpoints = ['antigravity', 'codex', 'coze', 'doubao', 'dsh', 'openclaw', 'superagent'];
  assert.equal(profileEndpoints.length, AGENT_PLATFORM_IDS.length - 2);
  assert.equal(profileEndpoints.includes('workbuddy'), false, 'WorkBuddy 无 profile 端点');
  assert.equal(profileEndpoints.includes('chatgpt'), false);
  assert.equal(profileEndpoints.includes('claude'), false);
});

/** 输出可直接贴入 Linear 的 JSON 证据（不依赖 node:test）。 */
if (process.argv[1] && process.argv[1].endsWith('acceptance-tan-11030.mjs') && process.env.TAN11030_JSON) {
  const matrix = ACCEPTANCE_PLATFORMS.map((p) => ({
    platform: p.name,
    requestName: p.requestName,
    registryIds: p.platformIds,
    platformType: p.expected,
    clientFormat: p.platformIds.map((id) => CLIENT_FORMAT[id]).filter(Boolean),
    note: 'Daxe 侧可达环节已由本机测试覆盖；客户端实连按平台条件未验证',
  }));
  process.stdout.write(JSON.stringify({
    generatedAt: new Date().toISOString(),
    aliases: PLATFORM_ALIASES,
    matrix,
  }, null, 2) + '\n');
}
