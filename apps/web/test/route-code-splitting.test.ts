import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const ts = await import('typescript');

function specifiers(source: string, fileName: string) {
  const ast = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const staticValueImports = new Set<string>();
  const dynamicImports = new Set<string>();
  const visit = (node: import('typescript').Node): void => {
    if (
      ts.isImportDeclaration(node)
      && ts.isStringLiteral(node.moduleSpecifier)
      && !node.importClause?.isTypeOnly
    ) {
      staticValueImports.add(node.moduleSpecifier.text);
    }
    if (
      ts.isCallExpression(node)
      && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments[0]
      && ts.isStringLiteralLike(node.arguments[0])
    ) {
      dynamicImports.add(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return { staticValueImports, dynamicImports };
}

test('构建：esbuild 输出 ESM 分片，入口与 index.html 使用根绝对路径', () => {
  const build = readFileSync(new URL('../scripts/build.mjs', import.meta.url), 'utf8');
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  for (const flag of [
    "'--outdir=dist'",
    "'--entry-names=[name]'",
    "'--format=esm'",
    "'--splitting'",
    "'--chunk-names=chunks/[name]-[hash]'",
  ]) {
    assert.ok(build.includes(flag), `build.mjs 应包含 ${flag}`);
  }
  assert.match(html, /<script type="module" src="\/main\.js"><\/script>/);
  assert.doesNotMatch(html, /src="\.\/main\.js"/);
});

test('路由：重型页面只允许动态 import，不在 main.ts 顶部静态求值', () => {
  const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
  const { staticValueImports, dynamicImports } = specifiers(main, 'main.ts');
  const lazyModules = [
    './features/workbench/UnifiedWorkbench.tsx',
    './features/kb/index.ts',
    './features/kb/MemoryLibrary.tsx',
    './features/automation/AutomationPanel.ts',
    './features/admin/AdminUsers.ts',
    './features/admin/AdminMessages.ts',
    './features/admin/Feedback.tsx',
    './features/settings/usage/dashboard.ts',
    './features/settings/providers/index.ts',
    './features/settings/sync/index.ts',
    './features/settings/connection/index.ts',
    './features/onboarding/mount.ts',
    './features/onboarding/WizardStepForms.ts',
    './features/search/SearchPage.ts',
    './features/agents/AgentWorkbench.tsx',
    './features/projects/view.ts',
    './features/projects/ProjectAgents.tsx',
    './features/initiatives/view.ts',
    './features/issues/SmartIssues.tsx',
    './features/teams/TeamSettings.ts',
    './features/teams/TeamInvitePanel.tsx',
    './features/teams/TeamsPage.ts',
    './features/inbox/InboxList.tsx',
    './features/devices/DevicesPanel.tsx',
    './features/runs/runsConsole.tsx',
    './features/approvals/ApprovalsPage.ts',
    './features/issue-templates/create-dialog.ts',
  ];
  for (const modulePath of lazyModules) {
    assert.ok(!staticValueImports.has(modulePath), `${modulePath} 不应静态 import`);
    assert.ok(dynamicImports.has(modulePath), `${modulePath} 应通过动态 import() 加载`);
  }
});

test('代码审查：事项详情经 LazyIssueDetail 动态拆出，列表入口不静态带入 review', () => {
  const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
  const wrapper = read('../src/features/issues/LazyIssueDetail.tsx');
  const wrapperImports = specifiers(wrapper, 'LazyIssueDetail.tsx');
  assert.ok(wrapperImports.dynamicImports.has('./IssueDetail.tsx'));
  assert.ok(!wrapperImports.staticValueImports.has('./IssueDetail.tsx'));

  for (const entry of [
    '../src/features/issues/IssueListView.tsx',
    '../src/features/workspace/LinearPages.tsx',
  ]) {
    const parsed = specifiers(read(entry), entry);
    assert.ok(!parsed.staticValueImports.has('./IssueDetail.tsx'));
    assert.ok(!parsed.staticValueImports.has('../issues/IssueDetail.tsx'));
    assert.ok(parsed.staticValueImports.has(
      entry.endsWith('IssueListView.tsx') ? './LazyIssueDetail.tsx' : '../issues/LazyIssueDetail.tsx',
    ));
  }
});

test('重型页面、看板拖拽与英文词典只走动态 import，不回到首屏静态图', () => {
  const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
  const main = specifiers(read('../src/main.ts'), 'main.ts');
  for (const modulePath of [
    './features/chat/ChatPage.tsx',
    './features/auth/AuthPage.tsx',
    './features/workspace/LinearPages.tsx',
    './features/settings/updates/UpdatesPage.tsx',
  ]) {
    assert.ok(!main.staticValueImports.has(modulePath), `${modulePath} 不应静态 import`);
    assert.ok(main.dynamicImports.has(modulePath), `${modulePath} 应通过动态 import() 加载`);
  }

  const language = specifiers(read('../src/lib/language.ts'), 'language.ts');
  assert.ok(!language.staticValueImports.has('./english.ts'), 'english.ts 不应被语言工具静态 import');
  assert.ok(language.dynamicImports.has('./english.ts'), 'english.ts 应在切换英文时动态 import()');

  const lazyBoard = specifiers(
    read('../src/features/issues/LazyIssueBoardView.tsx'),
    'LazyIssueBoardView.tsx',
  );
  assert.ok(!lazyBoard.staticValueImports.has('./IssueBoardView.tsx'));
  assert.ok(lazyBoard.dynamicImports.has('./IssueBoardView.tsx'));
  for (const [file, boardPath, lazyPath] of [
    ['../src/features/issues/IssueListView.tsx', './IssueBoardView.tsx', './LazyIssueBoardView.tsx'],
    ['../src/features/workspace/LinearPages.tsx', '../issues/IssueBoardView.tsx', '../issues/LazyIssueBoardView.tsx'],
  ] as const) {
    const parsed = specifiers(read(file), file);
    assert.ok(!parsed.staticValueImports.has(boardPath), `${file} 不应静态带入看板`);
    assert.ok(parsed.staticValueImports.has(lazyPath), `${file} 应使用懒加载看板入口`);
  }
});

test('Web 不再从带 zod schema 的 core 入口导入值，避免 443 KB 共享 chunk 回归', () => {
  const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
  const forbidden = new Set([
    '@daex/core/issue-templates',
    '@daex/core/mcp-guide',
    '@daex/core/issue-planning',
  ]);
  for (const file of [
    '../src/features/issue-templates/api.ts',
    '../src/features/issue-templates/create-dialog.ts',
    '../src/features/issue-templates/IssueTemplateSettings.ts',
    '../src/features/issues/SmartIssues.tsx',
    '../src/features/kb/MemoryLibrary.tsx',
  ]) {
    const parsed = specifiers(read(file), file);
    for (const specifier of parsed.staticValueImports) {
      assert.ok(!forbidden.has(specifier), `${file} 不应静态导入 ${specifier}`);
    }
  }
});
