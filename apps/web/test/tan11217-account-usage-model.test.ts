import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  accountPoolIndicator,
  accountProviderForAgent,
  earliestCooldownUntil,
  formatRemaining,
  loginGuide,
  moveRelayCandidate,
  nextPrimaryPriority,
  profileStatusCounts,
  profileStatusLabel,
  relayChainNodes,
  suggestProfileDir,
  type AccountProfile,
} from '../src/features/accounts/model.ts';
import {
  extractRelayEvents,
  parseAccountRelayEvent,
  relayEventSentence,
  type RelayEventLogRow,
} from '../src/features/accounts/relay-events.ts';
import { Shell } from '../src/components/layout/shell.ts';
import { pageLabel, parseRoute } from '../src/features/navigation/routes.ts';
import { ROUTE_STYLE_NAMES } from '../src/lib/route-style.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(HERE, '..');
const mainSource = readFileSync(resolve(WEB, 'src/main.ts'), 'utf8');

const NOW = Date.parse('2026-12-20T08:00:00.000Z');

function profile(overrides: Partial<AccountProfile> & Pick<AccountProfile, 'id'>): AccountProfile {
  return {
    teamId: 'team-1',
    agentId: 'agent-1',
    provider: 'codex',
    label: overrides.id,
    profileDir: `accounts/codex/${overrides.id}`,
    sessionShareMode: 'shared',
    billingType: 'subscription',
    priority: 100,
    enabled: true,
    state: 'healthy',
    cooldownUntil: null,
    lastFaultCode: null,
    lastErrorSummary: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

const profiles: AccountProfile[] = [
  profile({ id: 'a1', label: 'Codex-主号', priority: 20 }),
  profile({
    id: 'a2',
    label: 'Codex-备用',
    priority: 10,
    state: 'cooling',
    cooldownUntil: '2026-12-20T10:30:00.000Z',
    lastFaultCode: 'quota-exhausted',
    lastErrorSummary: 'usage limit reached',
  }),
  profile({ id: 'a3', label: 'Claude-主号', priority: 30, state: 'circuit_open', lastFaultCode: 'risk-blocked' }),
  profile({ id: 'a4', label: 'Codex-停用', priority: 0, enabled: false }),
  profile({
    id: 'b1',
    label: 'Antigravity-主号',
    agentId: 'agent-2',
    provider: 'antigravity',
    priority: 50,
    teamId: 'team-2',
  }),
];

test('TAN-11217 账户用量模型：priority 排序、KPI 计数与冷却倒计时', () => {
  const sorted = [...profiles].sort((left, right) => left.priority - right.priority);
  assert.deepEqual(sorted.map((item) => item.id), ['a4', 'a2', 'a1', 'a3', 'b1']);

  const counts = profileStatusCounts(profiles);
  assert.deepEqual(counts, { healthy: 2, enabled: 4, cooling: 1, circuitOpen: 1, total: 5 });

  assert.equal(earliestCooldownUntil(profiles), '2026-12-20T10:30:00.000Z');
  assert.equal(formatRemaining(2 * 60 * 60_000 + 30 * 60_000), '2h 30m');
  assert.equal(formatRemaining(45_000), '45s');
  assert.equal(formatRemaining(0), '即将恢复');
  assert.equal(profileStatusLabel(profiles[1]!, NOW), '冷却中 · 剩余 2h 30m');
  assert.equal(profileStatusLabel(profiles[2]!, NOW), '已熔断');
  assert.equal(profileStatusLabel(profiles[0]!, NOW), '已登录');

  assert.equal(accountPoolIndicator([profiles[1]!]), 'cooling');
  assert.equal(accountPoolIndicator(profiles), 'circuit_open');
  assert.equal(accountPoolIndicator([profiles[0]!]), null);
});

test('TAN-11217 账户用量模型：接力链节点顺序 / 启停 / 上移下移', () => {
  const team = profiles.filter((item) => item.teamId === 'team-1');
  const nodes = relayChainNodes(['a1', 'a3'], team);
  assert.deepEqual(nodes.slice(0, 2).map((node) => [node.profile.id, node.enabled, node.order]), [
    ['a1', true, 1],
    ['a3', true, 2],
  ]);
  assert.equal(nodes.filter((node) => node.enabled).length, 2);
  assert.ok(nodes.slice(2).every((node) => node.enabled === false && node.order === null));
  // 未勾选节点按 priority 升序排在后面
  assert.deepEqual(nodes.slice(2).map((node) => node.profile.id), ['a4', 'a2']);

  assert.deepEqual(moveRelayCandidate(['a1', 'a3'], 'a3', -1), ['a3', 'a1']);
  assert.deepEqual(moveRelayCandidate(['a1', 'a3'], 'a1', -1), ['a1', 'a3']);
  assert.deepEqual(moveRelayCandidate(['a1', 'a3'], 'missing', 1), ['a1', 'a3']);
  assert.equal(
    nextPrimaryPriority(
      { id: 'a1', priority: 20 },
      [
        { id: 'a1', priority: 20 },
        { id: 'a2', priority: 10 },
      ],
    ),
    9,
    '设为主力应把 priority 调整到当前最小值之前',
  );
});

test('TAN-11217 账户用量模型：provider / 默认目录 / 登录引导', () => {
  assert.equal(accountProviderForAgent({ adapterType: 'codex' }), 'codex');
  assert.equal(accountProviderForAgent({ adapterType: 'antigravity' }), 'antigravity');
  assert.equal(accountProviderForAgent({ adapterType: 'claude' }), 'claude');
  assert.equal(accountProviderForAgent({ adapterType: 'dsh' }), 'api_key');
  assert.equal(
    suggestProfileDir('agent-12345678', 'codex', ['accounts/codex/agent-12-1']),
    'accounts/codex/agent-12-2',
  );

  const codex = loginGuide({
    profileDir: 'accounts/codex/a1',
    provider: 'codex',
    billingType: 'subscription',
    label: 'Codex-主号',
  });
  assert.equal(codex.command, 'CODEX_HOME=accounts/codex/a1 codex login');
  const antigravity = loginGuide({
    profileDir: 'accounts/antigravity/a2',
    provider: 'antigravity',
    billingType: 'subscription',
    label: 'Antigravity-主号',
  });
  assert.match(antigravity.command ?? '', /agy login/);
  const apiKey = loginGuide({
    profileDir: 'accounts/api_key/a3',
    provider: 'api_key',
    billingType: 'api_key',
    label: 'API Key',
  });
  assert.equal(apiKey.command, null);
  assert.match(apiKey.hint, /加密/);
});

test('TAN-11217 接力事件：日志 JSON 解析、倒序与紧凑文案', () => {
  const rows: RelayEventLogRow[] = [
    {
      id: 1,
      action: '账号接力',
      createdAt: '2026-12-20T05:12:00.000Z',
      detail: JSON.stringify({
        sourceProfileId: 'p1',
        sourceProfileLabel: 'Codex-主号',
        sourceProvider: 'codex',
        targetProfileId: 'p2',
        targetProfileLabel: 'Antigravity-主号',
        targetProvider: 'antigravity',
        faultCode: 'quota-exhausted',
        mode: 'cross-tool-handoff',
        result: 'succeeded',
      }),
    },
    {
      id: 2,
      action: '账号接力',
      createdAt: '2026-12-20T06:00:00.000Z',
      detail: JSON.stringify({
        sourceProfileLabel: 'Antigravity-主号',
        sourceProvider: 'antigravity',
        targetProfileLabel: null,
        faultCode: 'rate-limited',
        mode: 'native-resume',
        result: 'exhausted',
        earliestResetAt: '2026-12-20T10:30:00.000Z',
      }),
    },
    { id: 3, action: '安全接力已启动', createdAt: '2026-12-20T06:10:00.000Z', detail: 'not account relay' },
    { id: 4, action: '账号接力', createdAt: '2026-12-20T06:20:00.000Z', detail: '{broken json' },
  ];
  const events = extractRelayEvents(rows);
  assert.equal(events.length, 2);
  assert.deepEqual(events.map((event) => event.id), [2, 1]);
  assert.equal(events[0]!.earliestResetAt, '2026-12-20T10:30:00.000Z');
  assert.equal(events[0]!.result, 'exhausted');
  assert.equal(events[1]!.mode, 'cross-tool-handoff');

  assert.match(
    relayEventSentence(events[1]!),
    /^Codex-主号 额度耗尽 → 跨工具接力至 Antigravity-主号$/,
  );
  assert.match(relayEventSentence(events[0]!), /全部候选耗尽$/);
  // 容忍旧写法的别名并从 provider 推导 mode
  const lenient = parseAccountRelayEvent({
    id: 9,
    action: '账号接力：migrated',
    createdAt: '2026-12-20T07:00:00.000Z',
    detail: JSON.stringify({
      sourceLabel: 'Codex-备用',
      sourceProvider: 'codex',
      targetLabel: 'Claude-主号',
      targetProvider: 'claude',
      faultCode: 'rate-limited',
    }),
  });
  assert.ok(lenient);
  assert.equal(lenient.mode, 'cross-tool-handoff');
  assert.equal(lenient.result, 'succeeded');
});

test('TAN-11217 导航：左侧栏「工作区」新增账号管理一级入口并路由到 #/account-usage', () => {
  const html = Shell('expanded');
  const workspaceNav = html.slice(
    html.indexOf('工作区导航'),
    html.indexOf('工作台导航'),
  );
  assert.ok(workspaceNav.includes('账号管理'), '工作区导航应包含账号管理');
  assert.ok(workspaceNav.includes('href="#/account-usage"'), '账号管理应指向 #/account-usage');
  const order = ['自动化', '智能体', '记忆库', '账号管理'].map((label) => workspaceNav.indexOf(`>${label}<`));
  assert.ok(order.every((index) => index >= 0));
  assert.deepEqual([...order].sort((a, b) => a - b), order, '顺序应为 自动化→智能体→记忆库→账号管理');
  assert.ok(html.includes('aria-label="工作区导航"'));
  assert.ok(!html.slice(html.indexOf('常用导航'), html.indexOf('工作区导航')).includes('账号管理'));

  assert.equal(parseRoute('#/account-usage').page, 'account-usage');
  assert.equal(parseRoute('#/account-usage?x=1').page, 'account-usage');
  assert.equal(pageLabel('account-usage'), '账号管理');
});

test('TAN-11217 路由：账户用量走 mountLazyRoute 动态 import + accounts 独立样式', () => {
  assert.ok((ROUTE_STYLE_NAMES as readonly string[]).includes('accounts'));
  assert.ok(existsSync(resolve(WEB, 'src/styles/routes/accounts.css')));
  const entry = readFileSync(resolve(WEB, 'src/styles/routes/accounts.css'), 'utf8');
  assert.match(entry, /@import\s+['"]\.\/partials\/accounts\.css['"]/);
  assert.ok(existsSync(resolve(WEB, 'src/styles/routes/partials/accounts.css')));
  assert.ok(existsSync(resolve(WEB, 'src/styles/routes/partials/account-pool.css')));
  assert.ok(existsSync(resolve(WEB, 'src/styles/routes/partials/relay-trajectory.css')));

  assert.match(mainSource, /location\.hash\.startsWith\('#\/account-usage'\)/);
  assert.match(mainSource, /import\('\.\/features\/accounts\/AccountUsagePage\.tsx'\)/);
  const routeBlockStart = mainSource.indexOf("import('./features/accounts/AccountUsagePage.tsx')");
  assert.ok(routeBlockStart > 0);
  const routeBlock = mainSource.slice(routeBlockStart, routeBlockStart + 700);
  assert.match(routeBlock, /\['accounts'\]/, '账户用量路由应等待 accounts 路由样式');
  assert.match(mainSource, /accounts-page-active/);
  // 主入口不静态 import 账户用量页面（保持首屏 bundle 不膨胀）
  assert.ok(!/^import .*features\/accounts\/AccountUsagePage/m.test(mainSource));
  // AgentList 在智能体路由（懒加载）里，不在 main.ts 静态引入
  assert.ok(!mainSource.includes("features/accounts/AccountPoolDrawer"));
});

test('TAN-11217 接力监控 UI 接入事项执行记录与自动化轮巡展开面板', () => {
  const workbench = readFileSync(
    resolve(WEB, 'src/features/workbench/UnifiedWorkbench.tsx'),
    'utf8',
  );
  assert.match(workbench, /RelayTrajectory/, '事项执行记录应渲染账号接力轨迹');
  assert.match(workbench, /extractRelayEvents/);
  const patrol = readFileSync(
    resolve(WEB, 'src/features/automation/PatrolDashboard.tsx'),
    'utf8',
  );
  assert.match(patrol, /IssueRelayTrajectory/, '轮巡展开面板应接入接力轨迹');
  const issue = readFileSync(resolve(WEB, 'src/features/issues/IssueDetail.tsx'), 'utf8');
  assert.match(issue, /\/api\/account-relay-events/);
  assert.match(issue, /RelayTrajectory/);
  for (const domain of ['workbench', 'patrol', 'issue-detail']) {
    const css = readFileSync(resolve(WEB, `src/styles/routes/partials/${domain}.css`), 'utf8');
    assert.match(css, /@import\s+['"]\.\/relay-trajectory\.css['"]/, `${domain} 应共享接力轨迹样式`);
  }
  const agentsCss = readFileSync(resolve(WEB, 'src/styles/routes/agents.css'), 'utf8');
  assert.match(agentsCss, /@import\s+['"]\.\/partials\/account-pool\.css['"]/, '账号池抽屉样式应随 agents 路由加载');
});

test('已登录统计排除已注销和尚未探测的健康账号', () => {
  const rows = ['one', 'two', 'three'].map((id) => profile({ id }));
  assert.equal(profileStatusCounts(rows, { one: { loggedIn: true }, two: { loggedIn: false } }).healthy, 1);
});
