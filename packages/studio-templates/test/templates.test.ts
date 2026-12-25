import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  DesignPresetSchema,
  TemplateManifestSchema,
  TemplateSourceResolverRegistry,
} from '@daex/studio-core';
import {
  applyDesignPresetToContent,
  createBuiltinTemplateResolver,
  escapeTemplateValue,
  getBuiltinDesignPreset,
  getBuiltinTemplate,
  inferTemplateEscapeMode,
  listBuiltinDesignPresets,
  listBuiltinTemplates,
  parseBuiltinTemplateUri,
  readBuiltinTemplateFiles,
  renderTemplateFiles,
  renderTemplateString,
  resolveTemplateVariables,
  TemplateVariableValidationError,
} from '../src/index.ts';

const EXPECTED_TEMPLATE_IDS = ['web-admin-vite', 'web-react-vite', 'web-static-vite'] as const;
const EXPECTED_PRESET_IDS = [
  'dark-tech',
  'enterprise-dense',
  'minimal-mono',
  'modern-saas',
  'nordic-studio',
  'warm-editorial',
] as const;

test('3 套官方 Web 模板均通过 TemplateManifestSchema 且依赖声明与 package.json 一致', () => {
  const templates = listBuiltinTemplates();
  assert.deepEqual(
    templates.map((t) => t.id).sort(),
    [...EXPECTED_TEMPLATE_IDS],
  );

  for (const manifest of templates) {
    const validated = TemplateManifestSchema.parse(manifest);
    assert.equal(validated.projectType, 'web');
    assert.equal(validated.sourceType, 'builtin');
    assert.equal(validated.adapter, 'vite-web');
    assert.equal(validated.previewKind, 'web');

    const record = getBuiltinTemplate(validated.id);
    assert.ok(record, `应能读取模板 ${validated.id}`);
    assert.ok(existsSync(record.filesDir), `filesDir 应存在：${record.filesDir}`);

    const files = readBuiltinTemplateFiles(validated.id);
    assert.ok(files.length >= 6, `模板 ${validated.id} 文件数过少`);

    const pkgFile = files.find((f) => f.relativePath === 'package.json');
    assert.ok(pkgFile && typeof pkgFile.content === 'string', `${validated.id} 必须包含 package.json`);
    const pkg = JSON.parse(pkgFile.content) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      scripts?: Record<string, string>;
    };
    assert.deepEqual(pkg.dependencies ?? {}, validated.declarations.dependencies);
    assert.deepEqual(pkg.devDependencies ?? {}, validated.declarations.devDependencies);
    assert.deepEqual(pkg.scripts ?? {}, validated.declarations.scripts);

    const indexHtml = readFileSync(join(record.filesDir, 'index.html'), 'utf8');
    assert.match(indexHtml, /\{\{projectTitle\}\}/);
  }

  // 过滤查询与排序
  const adminOnly = listBuiltinTemplates({ tag: 'dashboard' });
  assert.deepEqual(
    adminOnly.map((t) => t.id),
    ['web-admin-vite'],
  );
  const searched = listBuiltinTemplates({ q: '工具' });
  assert.deepEqual(
    searched.map((t) => t.id),
    ['web-static-vite'],
  );
});

test('6 套内置 DESIGN.md 视觉风格预设均通过 DesignPresetSchema 且含完整 @theme 片段', () => {
  const presets = listBuiltinDesignPresets();
  assert.deepEqual(
    presets.map((p) => p.id).sort(),
    [...EXPECTED_PRESET_IDS],
  );

  for (const preset of presets) {
    const validated = DesignPresetSchema.parse(preset);
    assert.equal(validated.sourceType, 'builtin');
    assert.ok(validated.designMarkdown.length > 100);
    assert.ok(validated.previewSwatches.length >= 4);
    assert.ok(validated.tailwindThemeCss?.includes('@theme {'), `${validated.id} 缺少 @theme 片段`);
    assert.ok(validated.tailwindThemeCss?.includes('--color-primary:'), `${validated.id} 缺少 --color-primary`);
    assert.ok(validated.tailwindThemeCss?.includes('--color-background:'), `${validated.id} 缺少 --color-background`);
    assert.ok(validated.tailwindThemeCss?.includes('--font-sans:'), `${validated.id} 缺少 --font-sans`);
  }

  const darkPresets = listBuiltinDesignPresets({ themeMode: 'dark' });
  assert.ok(darkPresets.some((p) => p.id === 'dark-tech'));
  assert.ok(!darkPresets.some((p) => p.id === 'enterprise-dense'));

  // 非法 ID / 路径穿越直接返回 null
  assert.equal(getBuiltinDesignPreset('../minimal-mono'), null);
  assert.equal(getBuiltinTemplate('../../etc/passwd'), null);
});

test('3 套模板变量渲染、条件分支、校验报错及叠加 DESIGN.md 主题注入', () => {
  // 1. web-react-vite: split 布局 + 隐藏页脚 + 深色科技风格
  const reactRecord = getBuiltinTemplate('web-react-vite');
  assert.ok(reactRecord);
  const darkPreset = getBuiltinDesignPreset('dark-tech');
  assert.ok(darkPreset);

  const reactVars = resolveTemplateVariables(
    reactRecord.manifest,
    {
      projectTitle: 'Nebula AI',
      authorName: 'Nebula Team',
      layoutStyle: 'split',
      includeFooter: false,
    },
    {
      projectName: 'Nebula AI',
      projectSlug: 'nebula-ai',
      packageManager: 'pnpm',
      designPresetId: darkPreset.id,
      year: 2026,
    },
  );
  const reactRendered = renderTemplateFiles(
    readBuiltinTemplateFiles('web-react-vite'),
    reactVars,
    darkPreset,
  );
  const reactApp = reactRendered.find((f) => f.relativePath === 'src/App.tsx');
  assert.ok(reactApp && typeof reactApp.content === 'string');
  assert.match(reactApp.content, /Nebula AI/);
  assert.doesNotMatch(reactApp.content, /<footer/);
  assert.doesNotMatch(reactApp.content, /\{\{#if/);
  assert.doesNotMatch(reactApp.content, /\{\{projectTitle\}\}/);

  const reactCss = reactRendered.find((f) => f.relativePath === 'src/index.css');
  assert.ok(reactCss && typeof reactCss.content === 'string');
  assert.match(reactCss.content, /--color-background: #09090b/);
  assert.match(reactCss.content, /--color-primary: #22d3ee/);

  // 2. web-admin-vite: 保留页脚/侧栏折叠开关 + 温暖内容风
  const adminRecord = getBuiltinTemplate('web-admin-vite');
  assert.ok(adminRecord);
  const warmPreset = getBuiltinDesignPreset('warm-editorial');
  assert.ok(warmPreset);
  const adminVars = resolveTemplateVariables(
    adminRecord.manifest,
    { projectTitle: 'Editorial Hub', defaultRoute: '/records', collapsibleSidebar: false },
    { projectName: 'Editorial Hub', projectSlug: 'editorial-hub', designPresetId: warmPreset.id },
  );
  const adminRendered = renderTemplateFiles(
    readBuiltinTemplateFiles('web-admin-vite'),
    adminVars,
    warmPreset,
  );
  const adminShell = adminRendered.find((f) => f.relativePath === 'src/components/layout/AdminShell.tsx');
  assert.ok(adminShell && typeof adminShell.content === 'string');
  assert.doesNotMatch(adminShell.content, /PanelLeftClose/);
  const adminCss = adminRendered.find((f) => f.relativePath === 'src/index.css');
  assert.ok(adminCss && typeof adminCss.content === 'string');
  assert.match(adminCss.content, /--color-primary: #c2410c/);

  // 3. web-static-vite: CSS 变量块替换
  const staticRecord = getBuiltinTemplate('web-static-vite');
  assert.ok(staticRecord);
  const nordicPreset = getBuiltinDesignPreset('nordic-studio');
  assert.ok(nordicPreset);
  const staticVars = resolveTemplateVariables(
    staticRecord.manifest,
    { projectTitle: 'Nordic Tool', accentLabel: '格式化' },
    { projectName: 'Nordic Tool', projectSlug: 'nordic-tool', designPresetId: nordicPreset.id },
  );
  const staticRendered = renderTemplateFiles(
    readBuiltinTemplateFiles('web-static-vite'),
    staticVars,
    nordicPreset,
  );
  const staticHtml = staticRendered.find((f) => f.relativePath === 'index.html');
  assert.ok(staticHtml && typeof staticHtml.content === 'string');
  assert.match(staticHtml.content, /Nordic Tool/);
  assert.match(staticHtml.content, /格式化/);
  const staticTheme = staticRendered.find((f) => f.relativePath === 'src/styles/theme.css');
  assert.ok(staticTheme && typeof staticTheme.content === 'string');
  assert.match(staticTheme.content, /--color-primary: #0f766e/);
  assert.match(staticTheme.content, /--color-background: #f6f8f7/);

  // 变量校验异常：非法 select 选项与类型错误
  assert.throws(
    () =>
      resolveTemplateVariables(
        reactRecord.manifest,
        { layoutStyle: 'invalid-layout', includeFooter: 'yes' },
        { projectName: 'Bad', projectSlug: 'bad' },
      ),
    TemplateVariableValidationError,
  );

  // else 分支与未知占位符保留
  const renderedCond = renderTemplateString(
    '{{#if enabled}}ON{{else}}OFF{{/if}} {{unknownToken}}',
    { enabled: false },
  );
  assert.equal(renderedCond, 'OFF {{unknownToken}}');

  // 无 tailwindThemeCss 时的兜底 @theme 推导
  const fallbackTheme = applyDesignPresetToContent(
    'src/index.css',
    '/* @daxe:design-theme:start */\n/* @daxe:design-theme:end */',
    {
      ...nordicPreset,
      tailwindThemeCss: undefined,
    },
  );
  assert.match(fallbackTheme, /@theme \{/);
  assert.match(fallbackTheme, /--color-primary: #0f766e/);
});

test('createBuiltinTemplateResolver 解析 builtin:// 并拦截未知模板与路径穿越', async () => {
  assert.equal(parseBuiltinTemplateUri('builtin://web-react-vite'), 'web-react-vite');
  assert.throws(() => parseBuiltinTemplateUri('file:///etc/passwd'), /builtin:\/\//);
  assert.throws(() => parseBuiltinTemplateUri('builtin://../secret'), /非法路径片段/);
  assert.throws(() => parseBuiltinTemplateUri('builtin://web/../../secret'), /非法路径片段/);

  const registry = new TemplateSourceResolverRegistry();
  registry.register(createBuiltinTemplateResolver());

  const resolved = await registry.resolve({
    templateId: 'web-react-vite',
    source: { sourceType: 'builtin', uri: 'builtin://web-react-vite' },
  });
  assert.equal(resolved.manifest.id, 'web-react-vite');
  assert.equal(resolved.sourceType, 'builtin');
  assert.ok((resolved.files?.length ?? 0) >= 6);

  await assert.rejects(
    () =>
      registry.resolve({
        templateId: 'missing',
        source: { sourceType: 'builtin', uri: 'builtin://does-not-exist' },
      }),
    /未找到官方内置模板/,
  );

  await assert.rejects(
    () =>
      registry.resolve({
        templateId: 'escape',
        source: { sourceType: 'builtin', uri: 'builtin://../escape' },
      }),
    /非法路径片段/,
  );
});

test('回归：含单引号/双引号/反斜杠/尖括号的普通名称按文件类型正确转义且 admin defaultRoute 生效', () => {
  assert.equal(inferTemplateEscapeMode('src/App.tsx'), 'js-string');
  assert.equal(inferTemplateEscapeMode('index.html'), 'html');
  assert.equal(inferTemplateEscapeMode('package.json'), 'json');
  assert.equal(inferTemplateEscapeMode('README.md'), 'none');

  const trickyName = `Bob's "Pro" \\ <Studio> & Co`;
  assert.equal(escapeTemplateValue(trickyName, 'html'), 'Bob&#39;s &quot;Pro&quot; \\ &lt;Studio&gt; &amp; Co');
  assert.equal(escapeTemplateValue(trickyName, 'js-string'), `Bob\\'s \\"Pro\\" \\\\ <Studio> & Co`);
  assert.equal(JSON.parse(`"${escapeTemplateValue(trickyName, 'json')}"`), trickyName);

  // triple-mustache 保留原文，double-mustache 按上下文转义
  assert.equal(
    renderTemplateString('{{name}} | {{{name}}}', { name: `A'B` }, { escapeMode: 'js-string' }),
    `A\\'B | A'B`,
  );

  // 1. web-react-vite：TSX 字符串与 HTML 元信息均正确转义
  const reactRecord = getBuiltinTemplate('web-react-vite');
  assert.ok(reactRecord);
  const reactVars = resolveTemplateVariables(
    reactRecord.manifest,
    { projectTitle: trickyName, projectDescription: trickyName, authorName: trickyName },
    { projectName: trickyName, projectSlug: 'bob-s-pro-studio' },
  );
  const reactFiles = renderTemplateFiles(readBuiltinTemplateFiles('web-react-vite'), reactVars);
  const reactHtml = reactFiles.find((f) => f.relativePath === 'index.html');
  const reactApp = reactFiles.find((f) => f.relativePath === 'src/App.tsx');
  assert.ok(reactHtml && typeof reactHtml.content === 'string');
  assert.ok(reactApp && typeof reactApp.content === 'string');
  assert.match(reactHtml.content, /<title>Bob&#39;s &quot;Pro&quot; \\ &lt;Studio&gt; &amp; Co<\/title>/);
  assert.match(reactApp.content, /const SITE_TITLE = 'Bob\\'s \\"Pro\\" \\\\ <Studio> & Co';/);

  // 2. web-admin-vite：App.tsx / SettingsPage.tsx 正确转义，且 defaultRoute='/records' 在 '/' 生效
  const adminRecord = getBuiltinTemplate('web-admin-vite');
  assert.ok(adminRecord);
  const adminVars = resolveTemplateVariables(
    adminRecord.manifest,
    { projectTitle: trickyName, defaultRoute: '/records' },
    { projectName: trickyName, projectSlug: 'bob-admin' },
  );
  const adminFiles = renderTemplateFiles(readBuiltinTemplateFiles('web-admin-vite'), adminVars);
  const adminApp = adminFiles.find((f) => f.relativePath === 'src/App.tsx');
  const adminRouter = adminFiles.find((f) => f.relativePath === 'src/router.tsx');
  assert.ok(adminApp && typeof adminApp.content === 'string');
  assert.ok(adminRouter && typeof adminRouter.content === 'string');
  assert.match(adminApp.content, /const SITE_TITLE = 'Bob\\'s \\"Pro\\" \\\\ <Studio> & Co';/);
  assert.match(adminRouter.content, /const DEFAULT_ROUTE_RAW: string = '\/records';/);
  assert.match(adminRouter.content, /if \(pathname === '\/'\) \{\s*return DEFAULT_ROUTE;\s*\}/);
  assert.match(adminRouter.content, /if \(pathname === '\/dashboard'\) \{\s*return '\/';\s*\}/);

  // 3. web-static-vite：HTML 与 JSON 均可安全解析
  const staticRecord = getBuiltinTemplate('web-static-vite');
  assert.ok(staticRecord);
  const staticVars = resolveTemplateVariables(
    staticRecord.manifest,
    { projectTitle: trickyName, projectDescription: trickyName, accentLabel: `Run "Now" & Go` },
    { projectName: trickyName, projectSlug: 'bob-static' },
  );
  const staticFiles = renderTemplateFiles(readBuiltinTemplateFiles('web-static-vite'), staticVars);
  const staticHtml = staticFiles.find((f) => f.relativePath === 'index.html');
  const staticPkg = staticFiles.find((f) => f.relativePath === 'package.json');
  assert.ok(staticHtml && typeof staticHtml.content === 'string');
  assert.ok(staticPkg && typeof staticPkg.content === 'string');
  assert.match(staticHtml.content, /Run &quot;Now&quot; &amp; Go/);
  assert.equal(JSON.parse(staticPkg.content).name, 'bob-static');
});
