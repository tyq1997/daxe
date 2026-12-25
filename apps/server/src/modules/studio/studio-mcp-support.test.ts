import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';

const OPEN_ENV = { DAEX_ALLOW_NO_AUTH: '1', LOG_LEVEL: 'silent' };
const REPO_NODE_MODULES = resolve(import.meta.dirname, '../../../../../node_modules');

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
    } catch {
      // Windows 临时目录句柄延迟释放
    }
  });
  return dir;
}

/** 真实 Vite 6 临时项目：build 命令显式走本地 vite.js，避免依赖宿主 PATH 里的 pnpm。 */
function createBuildableViteFixture(t: TestContext): { dir: string; mainTsPath: string } {
  const dir = makeTempDir(t, 'daex-studio-build-');
  const mainTsPath = join(dir, 'src', 'main.ts');
  assert.ok(existsSync(join(REPO_NODE_MODULES, 'vite', 'bin', 'vite.js')));
  symlinkSync(
    REPO_NODE_MODULES,
    join(dir, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, '.daxe'), { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'temp-build-project',
      private: true,
      type: 'module',
      scripts: { dev: 'vite', build: 'vite build' },
      devDependencies: { vite: '^6.3.5' },
    }),
    'utf8',
  );
  writeFileSync(
    join(dir, 'index.html'),
    '<!doctype html><html><body><div id="app">build ok</div><script type="module" src="/src/main.ts"></script></body></html>\n',
    'utf8',
  );
  writeFileSync(mainTsPath, "document.getElementById('app')!.textContent = 'build ok';\n", 'utf8');
  writeFileSync(
    join(dir, '.daxe', 'project.yaml'),
    [
      'schemaVersion: 1',
      'project:',
      "  name: 'Build Fixture'",
      '  type: web',
      'services:',
      '  - id: web',
      '    role: frontend',
      '    adapter: vite-web',
      '    cwd: .',
      '    packageManager: pnpm',
      '    commands:',
      '      dev: vite',
      '      build: node node_modules/vite/bin/vite.js build',
      'preview:',
      '  kind: web',
      '  defaultServiceId: web',
      '',
    ].join('\n'),
    'utf8',
  );
  return { dir, mainTsPath };
}

test('设计规范：from-template 的 designMarkdown 覆盖 DESIGN.md，默认 rules.md 写入 AI 自验证闭环', async (t) => {
  const root = makeTempDir(t, 'daex-studio-mcp-design-');
  const targetDir = join(root, 'custom-design-site');
  const app = buildApp({
    env: { ...OPEN_ENV, DAEX_DB_PATH: join(root, 'test.db') },
    studioScaffolder: { allowedRoots: [root] },
  });
  t.after(async () => {
    await app.close();
  });

  const response = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/from-template',
    payload: {
      projectName: '自定义设计站',
      targetDir,
      templateId: 'web-static-vite',
      designMarkdown: '# 自定义视觉规范\n\n- 主色：靛蓝\n- 圆角：12px',
      variables: { projectTitle: '自定义设计站' },
      checkEnv: false,
      initGit: false,
      installDeps: false,
      writeProjectMemory: false,
    },
  });
  assert.equal(response.statusCode, 201, response.body);
  const design = readFileSync(join(targetDir, '.daxe', 'DESIGN.md'), 'utf8');
  assert.equal(design, '# 自定义视觉规范\n\n- 主色：靛蓝\n- 圆角：12px\n');
  assert.equal(design.includes('设计规范\n\n## 视觉基调'), false);

  const rules = readFileSync(join(targetDir, '.daxe', 'rules.md'), 'utf8');
  assert.match(rules, /AI 自主验证闭环/);
  assert.match(rules, /修改代码 → `studio_get_status` 等 HMR\/预览就绪/);
  assert.match(rules, /`studio_get_errors` 确认 0 错误/);
  assert.match(rules, /`studio_capture_preview` 截图肉眼自检排版\/白屏/);
  assert.match(rules, /`studio_resolve_annotation` 核销/);
});

test('构建接口：POST /api/studio/projects/:id/build 真实运行 Vite 构建并返回诊断', async (t) => {
  const fixture = createBuildableViteFixture(t);
  const dbDir = makeTempDir(t, 'daex-studio-build-db-');
  const app = buildApp({
    env: { ...OPEN_ENV, DAEX_DB_PATH: join(dbDir, 'daex.db') },
    studio: { idleSweepIntervalMs: 0 },
  });
  t.after(async () => {
    await app.close();
  });

  const registered = await app.inject({
    method: 'POST',
    url: '/api/studio/projects',
    payload: { workspacePath: fixture.dir, name: 'Build Fixture' },
  });
  assert.equal(registered.statusCode, 201, registered.body);
  const project = registered.json() as { id: string; adapterId: string };
  assert.equal(project.adapterId, 'vite-web');

  const built = await app.inject({
    method: 'POST',
    url: `/api/studio/projects/${project.id}/build`,
    payload: {},
  });
  assert.equal(built.statusCode, 200, built.body);
  const result = built.json() as {
    ok: boolean;
    outputDir?: string;
    artifacts: Array<{ path: string }>;
    studioProjectId: string;
    serviceId: string;
    adapterId: string;
    diagnostics: unknown[];
    logs: string[];
  };
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  assert.equal(result.studioProjectId, project.id);
  assert.equal(result.serviceId, 'web');
  assert.equal(result.adapterId, 'vite-web');
  assert.equal(result.outputDir, 'dist');
  assert.ok(result.artifacts.some((artifact) => artifact.path.includes('index.html')));
  assert.ok(existsSync(join(fixture.dir, 'dist', 'index.html')));

  // 破坏源码后再构建：HTTP 仍为 200，但 ok=false 且带可读构建错误诊断。
  writeFileSync(fixture.mainTsPath, 'export const broken = (\n', 'utf8');
  const broken = await app.inject({
    method: 'POST',
    url: `/api/studio/projects/${project.id}/build`,
    payload: {},
  });
  assert.equal(broken.statusCode, 200, broken.body);
  const failed = broken.json() as {
    ok: boolean;
    artifacts: unknown[];
    diagnostics: Array<{ severity: string; message: string }>;
  };
  assert.equal(failed.ok, false);
  assert.equal(failed.artifacts.length, 0);
  assert.ok(failed.diagnostics.some((item) => item.severity === 'error'));

  const missing = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/not-a-project/build',
    payload: {},
  });
  assert.equal(missing.statusCode, 404);
  assert.match(missing.json().error.message, /Studio 项目不存在/);
});
