import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { Node as TsNode } from 'typescript';
import { ROUTE_STYLE_NAMES } from '../src/lib/route-style.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(HERE, '..');
const read = (rel: string): string => readFileSync(resolve(WEB, rel), 'utf8');

/** 递归读取一个 CSS 入口及其本地 @import 源（用于同时校验核心与路由样式源）。 */
function collectCss(entry: string, seen = new Set<string>()): Set<string> {
  const file = resolve(WEB, entry);
  if (seen.has(file)) return seen;
  seen.add(file);
  const css = readFileSync(file, 'utf8');
  for (const match of css.matchAll(/@import\s+['"]([^'"]+)['"]/g)) {
    const href = match[1]!;
    if (!href.startsWith('.')) continue;
    const next = resolve(dirname(file), href);
    if (existsSync(next)) collectCss(next, seen);
  }
  return seen;
}

test('路由样式入口与 ROUTE_STYLE_NAMES 一一对应，构建产物写入 dist/styles/', () => {
  const entries = readdirSync(resolve(WEB, 'src/styles/routes'))
    .filter((name) => name.endsWith('.css'))
    .map((name) => name.replace(/\.css$/, ''))
    .sort();
  assert.deepEqual(entries, [...ROUTE_STYLE_NAMES].sort());
  const build = read('scripts/build.mjs');
  assert.match(build, /readdirSync\(resolve\(root, 'src\/styles\/routes'\)\)/);
  assert.match(build, /dist\/styles\/\$\{name\}/);
  for (const name of ROUTE_STYLE_NAMES) {
    const entry = read(`src/styles/routes/${name}.css`);
    assert.match(entry, /@import\s+['"]\.\/partials\/|\/workflow-feedback\.css['"]/, `${name} 入口应有样式来源`);
  }
  assert.match(read('index.html'), /<link rel="stylesheet" href="\/styles\.css" data-daex-core-style \/>/);
});

test('核心样式源已剥离重型路由专有规则：自动化/工作台/审查/知识库/后台/引导/设置等', () => {
  const coreFiles = new Set<string>([
    ...collectCss('src/styles/input.css'),
    ...collectCss('src/assets/brand/workspace-shell.css'),
  ]);
  const core = [...coreFiles].map((file) => readFileSync(file, 'utf8')).join('\n');
  // The team dialog is also launched from onboarding before the teams route is loaded.
  assert.match(core, /\.create-team-dialog\s*\{[^}]*flex-direction:\s*column/);
  assert.match(core, /\.create-team-dialog label\s*\{[^}]*flex-direction:\s*column/);
  const markers: Record<string, string[]> = {
    patrol: ['.patrol__panel', '.pd-row'],
    workbench: ['.wb-root', '.wb-diff-line'],
    review: ['.ir-diff-line'],
    knowledge: ['.kb-page', '.memory-library'],
    admin: ['.admin-table'],
    onboarding: ['.wizard-step'],
    settings: ['.updates-page'],
    projects: ['.project-detail__hero'],
    initiatives: ['.initiative-row'],
    runs: ['.runs-console'],
    teams: ['.teams-page'],
    'issue-detail': ['.comment-thread', '.issue-detail-head'],
    chat: ['.chat-split-grid'],
    'smart-issues': ['.si-tabs'],
    workflow: ['.approval-dialog', '.workflow-page'],
  };
  for (const [domain, list] of Object.entries(markers)) {
    for (const marker of list) {
      assert.ok(!core.includes(marker), `核心样式不应再包含 ${domain} 的专有规则 ${marker}`);
    }
    const routeCss = [...collectCss(`src/styles/routes/${domain}.css`)]
      .map((file) => readFileSync(file, 'utf8'))
      .join('\n');
    assert.ok(list.some((marker) => routeCss.includes(marker)), `${domain} 路由样式应保有其专有规则`);
  }
});

test('main.ts 按路由注入按需样式；会话/事项详情与样式并行等待、不先渲染', async () => {
  const ts = await import('typescript');
  const mainPath = resolve(WEB, 'src/main.ts');
  const main = readFileSync(mainPath, 'utf8');
  const sf = ts.createSourceFile('main.ts', main, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const routes: Array<[string, string[]]> = [
    ['./features/accounts/AccountUsagePage.tsx', ['accounts']],
    ['./features/workbench/UnifiedWorkbench.tsx', ['workbench']],
    ['./features/automation/AutomationPanel.ts', ['patrol']],
    ['./features/kb/index.ts', ['knowledge']],
    ['./features/kb/MemoryLibrary.tsx', ['knowledge']],
    ['./features/settings/usage/dashboard.ts', ['settings']],
    ['./features/settings/providers/index.ts', ['settings']],
    ['./features/settings/sync/index.ts', ['settings']],
    ['./features/settings/connection/index.ts', ['settings']],
    ['./features/devices/DevicesPanel.tsx', ['settings']],
    ['./features/admin/AdminUsers.ts', ['admin']],
    ['./features/admin/AdminMessages.ts', ['admin']],
    ['./features/admin/Feedback.tsx', ['admin']],
    ['./features/agents/AgentWorkbench.tsx', ['agents', 'workflow']],
    ['./features/inbox/InboxList.tsx', ['workflow']],
    ['./features/issues/SmartIssues.tsx', ['smart-issues']],
    ['./features/runs/runsConsole.tsx', ['runs']],
    ['./features/initiatives/view.ts', ['initiatives']],
    ['./features/projects/view.ts', ['projects']],
    ['./features/teams/TeamSettings.ts', ['teams']],
    ['./features/teams/TeamsPage.ts', ['teams']],
    ['./features/approvals/ApprovalsPage.ts', ['workflow']],
    ['./features/onboarding/mount.ts', ['onboarding', 'agents', 'workflow']],
    ['./features/onboarding/WizardStepForms.ts', ['onboarding']],
  ];
  const calls: Array<{ load: string; styles: string; label: string }> = [];
  const visit = (node: TsNode): void => {
    if (
      ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === 'mountLazyRoute'
    ) {
      const args = node.arguments;
      calls.push({
        label: args[2]?.getText(sf) ?? '',
        load: args[3]?.getText(sf) ?? '',
        styles: args[5]?.getText(sf) ?? '',
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  assert.ok(calls.length >= 20, '应检查到 main.ts 的所有 mountLazyRoute 调用');
  for (const [modulePath, expectedStyles] of routes) {
    const call = calls.find((item) => item.load.includes(modulePath));
    assert.ok(call, `未找到挂载 ${modulePath} 的 mountLazyRoute 调用`);
    for (const style of expectedStyles) {
      assert.ok(call.styles.includes(`'${style}'`), `${modulePath} 应等待 ${style} 路由样式`);
    }
  }
  const updates = calls.find((call) => call.label.includes('应用更新'));
  assert.ok(updates, '应保留设置更新页的挂载调用');
  assert.ok(updates.styles.includes("'settings'"), '设置更新页应等待 settings 路由样式');

  assert.match(main, /if \(isRouteStyleLoaded\('chat'\) \|\| mountedChat\)/);
  assert.match(main, /ensureRouteStyle\('chat'\)/);
  const lazyDetail = read('src/features/issues/LazyIssueDetail.tsx');
  assert.match(lazyDetail, /ensureRouteStyle\('issue-detail'\)/);
  assert.match(lazyDetail, /ensureRouteStyle\('review'\)/);
  assert.match(lazyDetail, /Promise\.all\(\[\s*import\('\.\/IssueDetail\.tsx'\)/);

});
