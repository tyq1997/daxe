import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { build as viteBuild, createServer as createViteServer } from 'vite';
import {
  createTemporaryViteWrapperConfig,
  DAXE_COMP_ATTR,
  DAXE_LOC_ATTR,
  daxeStudioSourceLocPlugin,
  transformJsxSourceLoc,
  type SourceLocFrameworkTransform,
} from './vite-source-loc-plugin.ts';

function readAllFilesRecursively(dir: string): string[] {
  const contents: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      contents.push(...readAllFilesRecursively(full));
    } else if (st.isFile()) {
      contents.push(readFileSync(full, 'utf8'));
    }
  }
  return contents;
}

test('TAN-11268 AST 插件：TSX 节点准确注入相对路径、精确行列号与组件名且保持原行号不变', () => {
  const root = join(tmpdir(), 'daxe-ast-unit-root');
  const filePath = join(root, 'src', 'components', 'HeroBanner.tsx');
  const source = [
    'import React from "react";',
    '',
    'export function HeroBanner({ title }: { title: string }) {',
    '  return (',
    '    <>',
    '      <section className="hero">',
    '        <h1>{title}</h1>',
    '        <button type="button">立即体验</button>',
    '        <CustomBadge label="new" />',
    '      </section>',
    '    </>',
    '  );',
    '}',
  ].join('\n');

  const result = transformJsxSourceLoc(source, filePath, { root });
  assert.equal(result.changed, true);
  assert.equal(result.injectedCount, 3);
  // 行数严格一致，确保源码行号不偏移
  assert.equal(result.code.split('\n').length, source.split('\n').length);

  assert.match(
    result.code,
    /<section data-daxe-loc="src\/components\/HeroBanner\.tsx:6:7" data-daxe-comp="HeroBanner" className="hero">/,
  );
  assert.match(
    result.code,
    /<h1 data-daxe-loc="src\/components\/HeroBanner\.tsx:7:9" data-daxe-comp="HeroBanner">/,
  );
  assert.match(
    result.code,
    /<button data-daxe-loc="src\/components\/HeroBanner\.tsx:8:9" data-daxe-comp="HeroBanner" type="button">/,
  );
  // Fragment 与自定义组件不被注入，避免 React StrictMode/Fragment 属性告警
  assert.match(result.code, /<CustomBadge label="new" \/>/);
  assert.ok(!result.code.includes('<> data-daxe-loc'));
});

test('TAN-11268 AST 插件：支持箭头组件、forwardRef/memo、不重复注入已有属性', () => {
  const root = join(tmpdir(), 'daxe-ast-unit-root-2');
  const filePath = join(root, 'src', 'Button.tsx');
  const source = [
    'const ActionBtn = () => <button>Go</button>;',
    'const Wrapped = forwardRef(function FancyInput() {',
    '  return <input data-daxe-loc="manual:1:1" />;',
    '});',
  ].join('\n');

  const result = transformJsxSourceLoc(source, filePath, { root });
  assert.equal(result.injectedCount, 1);
  assert.ok(result.code.includes('<button data-daxe-loc="src/Button.tsx:1:25" data-daxe-comp="ActionBtn">'));
  assert.ok(result.code.includes('<input data-daxe-loc="manual:1:1" />'));
});

test('TAN-11268 AST 插件：支持 extraFrameworks 扩展槽位（预留 Vue/Svelte）', () => {
  const vueStub: SourceLocFrameworkTransform = {
    id: 'vue-custom',
    extensions: ['.vue'],
    transform(code, ctx) {
      return {
        code: code.replace('<div', `<div ${DAXE_LOC_ATTR}="${ctx.relPath}:1:1"`),
        injectedCount: 1,
        changed: true,
      };
    },
  };
  const root = join(tmpdir(), 'daxe-ast-vue-root');
  const plugin = daxeStudioSourceLocPlugin({ root, extraFrameworks: [vueStub] });
  const res = plugin.transform('<template><div>Hi</div></template>', join(root, 'src', 'App.vue'));
  assert.ok(res);
  assert.ok(res.code.includes(`${DAXE_LOC_ATTR}="src/App.vue:1:1"`));
});

test('TAN-11268 AST 插件：真实 Vite 6 开发态注入 data-daxe-loc 且 vite build 产物零注入、不改动用户源码', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'daxe-vite-loc-test-'));
  let wrapper: ReturnType<typeof createTemporaryViteWrapperConfig> | null = null;
  let server: Awaited<ReturnType<typeof createViteServer>> | null = null;

  try {
    mkdirSync(join(workDir, 'src'), { recursive: true });
    writeFileSync(
      join(workDir, 'package.json'),
      JSON.stringify({ name: 'loc-fixture', private: true, type: 'module' }, null, 2),
      'utf8',
    );
    writeFileSync(
      join(workDir, 'index.html'),
      '<!doctype html><html><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>',
      'utf8',
    );
    const appSource = [
      'export function App() {',
      '  return (',
      '    <main className="page">',
      '      <button id="cta">提交</button>',
      '    </main>',
      '  );',
      '}',
    ].join('\n');
    const mainSource = [
      'import { App } from "./App";',
      'console.log(typeof App);',
    ].join('\n');

    writeFileSync(join(workDir, 'src', 'App.tsx'), appSource, 'utf8');
    writeFileSync(join(workDir, 'src', 'main.tsx'), mainSource, 'utf8');

    // 1. 通过临时包装配置启动真实 Vite 开发服务器（不改用户源码）
    wrapper = createTemporaryViteWrapperConfig({
      sessionId: 'unit-loc-session',
      serviceCwd: workDir,
      projectRoot: workDir,
    });
    server = await createViteServer({
      configFile: wrapper.configPath,
      server: { middlewareMode: true },
      appType: 'spa',
      logLevel: 'silent',
    });

    const transformed = await server.transformRequest('/src/App.tsx');
    assert.ok(transformed?.code, 'Vite 开发态应成功转换 /src/App.tsx');
    assert.ok(
      transformed.code.includes('src/App.tsx:3:5'),
      `开发态输出应包含 main 的精确行列号，实际：${transformed.code}`,
    );
    assert.ok(
      transformed.code.includes('src/App.tsx:4:7'),
      `开发态输出应包含 button 的精确行列号，实际：${transformed.code}`,
    );
    assert.ok(
      transformed.code.includes(DAXE_COMP_ATTR) && transformed.code.includes('App'),
      '开发态输出应包含 data-daxe-comp="App"',
    );

    // 确认用户磁盘源码 100% 未被修改
    assert.equal(readFileSync(join(workDir, 'src', 'App.tsx'), 'utf8'), appSource);

    // 2. 真实 Vite 6 生产构建（即使加载插件或使用包装配置，apply: 'serve' 也确保产物零注入）
    await viteBuild({
      root: workDir,
      plugins: [daxeStudioSourceLocPlugin({ root: workDir })],
      logLevel: 'silent',
      build: {
        minify: false,
        outDir: 'dist',
      },
    });

    const distFiles = readAllFilesRecursively(join(workDir, 'dist'));
    assert.ok(distFiles.length > 0, '应生成 dist 构建产物');
    for (const content of distFiles) {
      assert.equal(
        content.includes(DAXE_LOC_ATTR),
        false,
        `生产构建产物不得包含 ${DAXE_LOC_ATTR}`,
      );
      assert.equal(
        content.includes(DAXE_COMP_ATTR),
        false,
        `生产构建产物不得包含 ${DAXE_COMP_ATTR}`,
      );
    }
  } finally {
    await server?.close().catch(() => {});
    wrapper?.cleanup();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('打包回归：@daex/server 将运行时依赖 typescript 声明在 dependencies 中，防止 pnpm deploy --prod 启动缺包', () => {
  const pkgPath = join(import.meta.dirname, '..', '..', '..', 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  assert.ok(
    pkg.dependencies?.typescript,
    'vite-source-loc-plugin 运行时直接 import typescript，必须位于 apps/server/package.json 的 dependencies 中',
  );
  assert.equal(
    pkg.devDependencies?.typescript,
    undefined,
    'typescript 不应重复保留在 devDependencies 中',
  );
});
