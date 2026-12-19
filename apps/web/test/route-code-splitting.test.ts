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
