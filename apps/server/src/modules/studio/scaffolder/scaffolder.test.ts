import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
import { test, type TestContext } from 'node:test';
import {
  parseStudioProjectYaml,
  TemplateManifestSchema,
  TemplateSourceResolverRegistry,
  type TemplateSourceResolver,
} from '@daex/studio-core';
import { createBuiltinTemplateResolver } from '@daex/studio-templates';
import { buildApp } from '../../../app.ts';
import { closeDatabase, openDatabase } from '../../../db/client.ts';
import { migrateDatabase } from '../../../db/migrate.ts';
import { MemoryEngine } from '../../agent-memory/memory-engine.ts';
import { AuthService } from '../../auth/service.ts';
import {
  checkStudioEnvironment,
  parseSemverVersion,
  ProjectDetectorRegistry,
  satisfiesMinVersion,
  type GitRunner,
  type InstallRunner,
  type ToolExecFn,
} from './index.ts';

function makeTempDir(t: TestContext, prefix = 'daex-studio-s2-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // Windows 临时句柄兜底
    }
  });
  return dir;
}

function createOkEnvMock(): ToolExecFn {
  return async (tool) => {
    if (tool === 'node') return { ok: true, stdout: 'v22.14.0\n', stderr: '' };
    if (tool === 'pnpm') return { ok: true, stdout: '10.34.9\n', stderr: '' };
    if (tool === 'npm') return { ok: true, stdout: '11.2.0\n', stderr: '' };
    if (tool === 'git') return { ok: true, stdout: 'git version 2.48.1.windows.1\n', stderr: '' };
    return { ok: false, stdout: '', stderr: 'not found' };
  };
}

function createOkGitMock(calls: string[][]): GitRunner {
  return async (_cwd, args) => {
    calls.push([...args]);
    if (args[0] === 'rev-parse') {
      return { ok: true, stdout: '1111111122222222333333334444444455555555\n', stderr: '', exitCode: 0 };
    }
    if (args[0] === 'config') {
      return { ok: false, stdout: '', stderr: '', exitCode: 1 };
    }
    return { ok: true, stdout: '', stderr: '', exitCode: 0 };
  };
}

test('env-check 解析版本号、支持缺失与低版本提示', async () => {
  assert.equal(parseSemverVersion('v24.18.0'), '24.18.0');
  assert.equal(parseSemverVersion('git version 2.55.0.windows.3'), '2.55.0');
  assert.equal(satisfiesMinVersion('22.13.0', '>=20.0.0'), true);
  assert.equal(satisfiesMinVersion('18.19.0', '>=20.0.0'), false);

  const missingReport = await checkStudioEnvironment({
    minNodeVersion: '>=20.0.0',
    execTool: async (tool) => {
      if (tool === 'node') return { ok: true, stdout: 'v18.17.0', stderr: '' };
      if (tool === 'npm') return { ok: true, stdout: '9.8.1', stderr: '' };
      return { ok: false, stdout: '', stderr: 'command not found' };
    },
  });
  assert.equal(missingReport.ok, false);
  assert.equal(missingReport.tools.node.meetsMinVersion, false);
  assert.equal(missingReport.tools.pnpm.available, false);
  assert.equal(missingReport.tools.git.available, false);
  assert.equal(missingReport.recommendedPackageManager, 'npm');
  assert.ok(missingReport.missingHints.some((hint) => hint.includes('18.17.0')));
  assert.ok(missingReport.missingHints.some((hint) => hint.includes('pnpm')));
  assert.ok(missingReport.missingHints.some((hint) => hint.includes('Git')));
});

test('API：列出模板与 DESIGN.md 预设、筛选与 404', async (t) => {
  const root = makeTempDir(t);
  const app = buildApp({
    env: {
      DAEX_ALLOW_NO_AUTH: '1',
      LOG_LEVEL: 'silent',
      DAEX_DB_PATH: join(root, 'test.db'),
    },
    studioScaffolder: { allowedRoots: [root], envExecTool: createOkEnvMock() },
  });
  t.after(async () => {
    await app.close();
  });

  const tplList = await app.inject({ method: 'GET', url: '/api/studio/templates' });
  assert.equal(tplList.statusCode, 200);
  const tplJson = tplList.json() as { items: Array<{ id: string }>; total: number };
  assert.equal(tplJson.total, 3);
  assert.deepEqual(
    tplJson.items.map((item) => item.id).sort(),
    ['web-admin-vite', 'web-react-vite', 'web-static-vite'],
  );

  const tplDetail = await app.inject({ method: 'GET', url: '/api/studio/templates/web-react-vite' });
  assert.equal(tplDetail.statusCode, 200);
  assert.equal(tplDetail.json().manifest.id, 'web-react-vite');
  assert.ok(tplDetail.json().files.includes('src/App.tsx'));

  const tpl404 = await app.inject({ method: 'GET', url: '/api/studio/templates/not-exists' });
  assert.equal(tpl404.statusCode, 404);

  const presetList = await app.inject({ method: 'GET', url: '/api/studio/design-presets' });
  assert.equal(presetList.statusCode, 200);
  assert.equal(presetList.json().total, 6);

  const presetDark = await app.inject({
    method: 'GET',
    url: '/api/studio/design-presets?category=dark-tech',
  });
  assert.equal(presetDark.statusCode, 200);
  assert.deepEqual(
    presetDark.json().items.map((p: { id: string }) => p.id),
    ['dark-tech'],
  );

  const preset404 = await app.inject({ method: 'GET', url: '/api/studio/design-presets/unknown' });
  assert.equal(preset404.statusCode, 404);

  const envRes = await app.inject({
    method: 'POST',
    url: '/api/studio/env/check',
    payload: { minNodeVersion: '>=20.0.0' },
  });
  assert.equal(envRes.statusCode, 200);
  assert.equal(envRes.json().ok, true);
  assert.equal(envRes.json().recommendedPackageManager, 'pnpm');
});

test('API：3 套模板一键创建并叠加 DESIGN.md、关联 Daxe 项目写入记忆及 SSE 进度流', async (t) => {
  const root = makeTempDir(t);
  const dbPath = join(root, 'studio.db');
  const db = openDatabase(dbPath);
  migrateDatabase(db);
  db.sqlite
    .prepare(
      "INSERT INTO teams (id, name, key, created_at, updated_at, version) VALUES ('team-s2', 'Studio 团队', 'STD', '2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z', 1)",
    )
    .run();
  db.sqlite
    .prepare(
      "INSERT INTO projects (id, name, slug, team_id) VALUES ('proj-existing', '官网项目', 'official-site', 'team-s2')",
    )
    .run();
  db.sqlite
    .prepare("INSERT INTO project_teams (project_id, team_id, is_primary) VALUES ('proj-existing', 'team-s2', 1)")
    .run();

  const gitCalls: string[][] = [];
  const installRunner: InstallRunner = async ({ onLog }) => {
    onLog({ stream: 'stdout', line: 'Progress: resolved 12, added 12', timestamp: new Date().toISOString() });
    onLog({ stream: 'stdout', line: 'Done in 0.8s', timestamp: new Date().toISOString() });
    return { ok: true, exitCode: 0 };
  };

  const app = buildApp({
    env: {
      DAEX_ALLOW_NO_AUTH: '1',
      LOG_LEVEL: 'silent',
      DAEX_DB_PATH: dbPath,
    },
    studioScaffolder: {
      allowedRoots: [root],
      envExecTool: createOkEnvMock(),
      gitRunner: createOkGitMock(gitCalls),
      installRunner,
    },
  });
  t.after(async () => {
    await app.close();
    closeDatabase(db);
  });

  const cases = [
    {
      templateId: 'web-react-vite',
      designPresetId: 'dark-tech',
      dir: join(root, 'site-react'),
      name: '星河官网',
      cssFile: 'src/index.css',
      expectedColor: '#22d3ee',
    },
    {
      templateId: 'web-admin-vite',
      designPresetId: 'warm-editorial',
      dir: join(root, 'site-admin'),
      name: 'Content Admin',
      cssFile: 'src/index.css',
      expectedColor: '#c2410c',
    },
    {
      templateId: 'web-static-vite',
      designPresetId: 'nordic-studio',
      dir: join(root, 'site-static'),
      name: 'Nordic Utility',
      cssFile: 'src/styles/theme.css',
      expectedColor: '#0f766e',
    },
  ] as const;

  for (let i = 0; i < cases.length; i++) {
    const item = cases[i]!;
    const res = await app.inject({
      method: 'POST',
      url: '/api/studio/projects/from-template',
      payload: {
        projectName: item.name,
        targetDir: item.dir,
        templateId: item.templateId,
        designPresetId: item.designPresetId,
        variables: { projectTitle: item.name },
        initGit: true,
        installDeps: i === 0,
        ...(i === 0 ? { daxeProjectId: 'proj-existing', writeProjectMemory: true } : {}),
        ...(i === 1 ? { createDaxeProject: true, teamId: 'team-s2', writeProjectMemory: true } : {}),
      },
    });
    assert.equal(res.statusCode, 201, res.body);
    const body = res.json();
    assert.equal(body.template.id, item.templateId);
    assert.equal(body.designPreset.id, item.designPresetId);

    const yamlText = readFileSync(join(item.dir, '.daxe', 'project.yaml'), 'utf8');
    const parsedConfig = parseStudioProjectYaml(yamlText);
    assert.equal(parsedConfig.project.templateId, item.templateId);
    assert.equal(parsedConfig.design.presetId, item.designPresetId);
    assert.equal(parsedConfig.services[0]?.adapter, 'vite-web');

    assert.ok(existsSync(join(item.dir, '.daxe', 'DESIGN.md')));
    assert.ok(existsSync(join(item.dir, '.daxe', 'rules.md')));
    const cssText = readFileSync(join(item.dir, item.cssFile), 'utf8');
    assert.ok(cssText.includes(item.expectedColor));

    assert.equal(body.git.initialized, true);
    assert.equal(body.git.commitSha, '1111111122222222333333334444444455555555');

    if (i === 0) {
      assert.equal(parsedConfig.project.daxeProjectId, 'proj-existing');
      assert.equal(body.memory.written, true);
      assert.equal(body.install.ok, true);

      // 验证 MemoryEngine 可召回刚写入的初始项目记忆
      const memoryEngine = new MemoryEngine({ db: () => db, env: {} });
      const hits = await memoryEngine.search('team-s2', '星河官网', 5, {
        userId: 'local-user',
        teamId: 'team-s2',
        projectId: 'proj-existing',
        shared: true,
      });
      memoryEngine.close();
      assert.ok(hits.some((hit) => hit.content.includes('web-react-vite')));

      // 验证 SSE 回放包含 stage、log、done 事件
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      const sseRes = await fetch(
        `${address}/api/studio/scaffolder/tasks/${body.taskId}/events?lastEventId=0`,
      );
      assert.equal(sseRes.status, 200);
      const reader = sseRes.body?.getReader();
      assert.ok(reader);
      const decoder = new TextDecoder();
      let sseText = '';
      while (!sseText.includes('event: done')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        sseText += decoder.decode(chunk.value, { stream: true });
      }
      await reader.cancel();
      assert.match(sseText, /event: stage/);
      assert.match(sseText, /event: log/);
      assert.match(sseText, /Progress: resolved 12/);
      assert.match(sseText, /event: done/);
    }

    if (i === 1) {
      assert.equal(body.daxeProject.created, true);
      assert.equal(parsedConfig.project.daxeProjectId, body.daxeProject.projectId);
      assert.equal(body.memory.written, true);
    }
  }

  assert.ok(gitCalls.length >= 3);
});

test('安全防线：非空目录保护、路径穿越与恶意 Resolver 文件逃逸拦截', async (t) => {
  const root = makeTempDir(t);
  const nonEmptyDir = join(root, 'non-empty');
  mkdirSync(nonEmptyDir, { recursive: true });
  writeFileSync(join(nonEmptyDir, 'keep.txt'), 'do not touch', 'utf8');

  const resolverRegistry = new TemplateSourceResolverRegistry();
  resolverRegistry.register(createBuiltinTemplateResolver());
  const evilResolver: TemplateSourceResolver = {
    sourceType: 'git_repo',
    canResolve: (source) => source.sourceType === 'git_repo',
    async resolve() {
      return {
        sourceType: 'git_repo',
        manifest: TemplateManifestSchema.parse({
          id: 'evil-template',
          name: 'Evil Template',
          version: '1.0.0',
          adapter: 'vite-web',
        }),
        files: [{ relativePath: '../escaped.txt', content: 'pwned' }],
      };
    },
  };
  resolverRegistry.register(evilResolver);

  const app = buildApp({
    env: {
      DAEX_ALLOW_NO_AUTH: '1',
      LOG_LEVEL: 'silent',
      DAEX_DB_PATH: join(root, 'sec.db'),
    },
    studioScaffolder: {
      allowedRoots: [root],
      envExecTool: createOkEnvMock(),
      resolverRegistry,
    },
  });
  t.after(async () => {
    await app.close();
  });

  // 1. 非空目录拒绝覆盖并保留原文件
  const conflictRes = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/from-template',
    payload: {
      projectName: 'Conflict Test',
      targetDir: nonEmptyDir,
      templateId: 'web-static-vite',
      initGit: false,
    },
  });
  assert.equal(conflictRes.statusCode, 409);
  assert.equal(conflictRes.json().error.code, 'CONFLICT');
  assert.equal(readFileSync(join(nonEmptyDir, 'keep.txt'), 'utf8'), 'do not touch');

  // 2. 相对路径拒绝
  const relRes = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/from-template',
    payload: {
      projectName: 'Rel Path',
      targetDir: './relative-dir',
      templateId: 'web-static-vite',
      initGit: false,
    },
  });
  assert.equal(relRes.statusCode, 400);
  assert.equal(relRes.json().error.code, 'PATH_UNSAFE');

  // 3. 含 .. 穿越路径拒绝
  const travRes = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/from-template',
    payload: {
      projectName: 'Traversal',
      targetDir: `${root}/sub/../../outside`,
      templateId: 'web-static-vite',
      initGit: false,
    },
  });
  assert.equal(travRes.statusCode, 400);
  assert.equal(travRes.json().error.code, 'PATH_UNSAFE');

  // 4. 系统根目录拒绝
  const rootPath = process.platform === 'win32' ? 'C:\\' : '/';
  const sysRes = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/from-template',
    payload: {
      projectName: 'System Root',
      targetDir: rootPath,
      templateId: 'web-static-vite',
      initGit: false,
    },
  });
  assert.equal(sysRes.statusCode, 400);
  assert.equal(sysRes.json().error.code, 'PATH_UNSAFE');

  // 5. 恶意自定义模板源尝试写 ../escaped.txt 必须拦截
  const evilTarget = join(root, 'evil-out');
  const evilRes = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/from-template',
    payload: {
      projectName: 'Evil Out',
      targetDir: evilTarget,
      source: { sourceType: 'git_repo', repoUrl: 'https://example.com/evil.git' },
      initGit: false,
    },
  });
  assert.equal(evilRes.statusCode, 400);
  assert.equal(evilRes.json().error.code, 'PATH_UNSAFE');
  assert.equal(existsSync(join(root, 'escaped.txt')), false);
});

test('导入已有本地目录自动探测（Vite pnpm / Vite npm / 通用 Node / 纯静态 HTML）且无损保护', async (t) => {
  const root = makeTempDir(t);
  const app = buildApp({
    env: {
      DAEX_ALLOW_NO_AUTH: '1',
      LOG_LEVEL: 'silent',
      DAEX_DB_PATH: join(root, 'import.db'),
    },
    studioScaffolder: { allowedRoots: [root], envExecTool: createOkEnvMock() },
  });
  t.after(async () => {
    await app.close();
  });

  // 1. Vite + pnpm-lock.yaml + 自定义端口
  const vitePnpmDir = join(root, 'legacy-vite-pnpm');
  mkdirSync(vitePnpmDir, { recursive: true });
  writeFileSync(
    join(vitePnpmDir, 'package.json'),
    JSON.stringify({
      name: 'legacy-vite-pnpm',
      scripts: { dev: 'vite', build: 'vite build', preview: 'vite preview' },
      dependencies: { react: '^19.0.0' },
      devDependencies: { vite: '^6.0.0' },
    }),
    'utf8',
  );
  writeFileSync(join(vitePnpmDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8');
  writeFileSync(
    join(vitePnpmDir, 'vite.config.ts'),
    'export default { server: { port: 4178 } };\n',
    'utf8',
  );
  const originalPkgContent = readFileSync(join(vitePnpmDir, 'package.json'), 'utf8');

  // dryRun 不落盘
  const dryRes = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/import',
    payload: { dirPath: vitePnpmDir, dryRun: true },
  });
  assert.equal(dryRes.statusCode, 200);
  assert.equal(dryRes.json().detected.adapter, 'vite-web');
  assert.equal(dryRes.json().detected.packageManager, 'pnpm');
  assert.equal(dryRes.json().detected.port, 4178);
  assert.equal(dryRes.json().detected.commands.dev, 'pnpm run dev');
  assert.equal(existsSync(join(vitePnpmDir, '.daxe', 'project.yaml')), false);

  // 正式导入生成 .daxe 且不修改原 package.json
  const importRes = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/import',
    payload: { dirPath: vitePnpmDir, designPresetId: 'minimal-mono' },
  });
  assert.equal(importRes.statusCode, 201);
  assert.equal(readFileSync(join(vitePnpmDir, 'package.json'), 'utf8'), originalPkgContent);
  const importedYaml = parseStudioProjectYaml(
    readFileSync(join(vitePnpmDir, '.daxe', 'project.yaml'), 'utf8'),
  );
  assert.equal(importedYaml.services[0]?.adapter, 'vite-web');
  assert.equal(importedYaml.services[0]?.port, 4178);
  assert.equal(importedYaml.design.presetId, 'minimal-mono');

  // 再次导入不覆盖已有 .daxe/project.yaml
  const secondImport = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/import',
    payload: { dirPath: vitePnpmDir, name: 'Should Not Overwrite' },
  });
  assert.equal(secondImport.statusCode, 201);
  assert.equal(secondImport.json().existingConfigPreserved, true);
  assert.equal(secondImport.json().config.project.name, 'legacy-vite-pnpm');

  // 2. Vite + npm
  const viteNpmDir = join(root, 'legacy-vite-npm');
  mkdirSync(viteNpmDir, { recursive: true });
  writeFileSync(
    join(viteNpmDir, 'package.json'),
    JSON.stringify({
      name: 'vite-npm-app',
      scripts: { dev: 'vite', build: 'vite build' },
      devDependencies: { vite: '^6.0.0' },
    }),
    'utf8',
  );
  writeFileSync(join(viteNpmDir, 'package-lock.json'), '{}', 'utf8');
  const npmRes = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/import',
    payload: { dirPath: viteNpmDir },
  });
  assert.equal(npmRes.statusCode, 201);
  assert.equal(npmRes.json().detected.adapter, 'vite-web');
  assert.equal(npmRes.json().detected.packageManager, 'npm');
  assert.equal(npmRes.json().detected.commands.dev, 'npm run dev');

  // 3. 通用 Node Web（Next.js）
  const nextDir = join(root, 'legacy-next');
  mkdirSync(nextDir, { recursive: true });
  writeFileSync(
    join(nextDir, 'package.json'),
    JSON.stringify({
      name: 'next-site',
      scripts: { dev: 'next dev -p 3100', build: 'next build' },
      dependencies: { next: '^15.0.0', react: '^19.0.0' },
    }),
    'utf8',
  );
  const nextRes = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/import',
    payload: { dirPath: nextDir },
  });
  assert.equal(nextRes.statusCode, 201);
  assert.equal(nextRes.json().detected.adapter, 'generic-web');
  assert.equal(nextRes.json().detected.framework, 'nextjs');
  assert.equal(nextRes.json().detected.port, 3100);

  // 4. 纯静态 HTML 目录
  const staticDir = join(root, 'legacy-static');
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(staticDir, 'index.html'), '<h1>Hello Static</h1>', 'utf8');
  const staticRes = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/import',
    payload: { dirPath: staticDir },
  });
  assert.equal(staticRes.statusCode, 201);
  assert.equal(staticRes.json().detected.adapter, 'generic-web');
  assert.equal(staticRes.json().detected.role, 'static');
  assert.equal(staticRes.json().detected.packageManager, 'none');
});

test('扩展性验证：零改动主流程接入第三方模板源（Electron App）与自定义探测器', async (t) => {
  const root = makeTempDir(t);
  const resolverRegistry = new TemplateSourceResolverRegistry();
  resolverRegistry.register(createBuiltinTemplateResolver());

  // 模拟 S9 扩展注册的 git_repo Electron 模板源
  const electronResolver: TemplateSourceResolver = {
    sourceType: 'git_repo',
    canResolve: (source) => source.sourceType === 'git_repo',
    async resolve() {
      return {
        sourceType: 'git_repo',
        manifest: TemplateManifestSchema.parse({
          id: 'electron-starter',
          name: 'Electron Desktop Starter',
          version: '1.2.0',
          projectType: 'app',
          platforms: ['desktop'],
          adapter: 'electron-app',
          previewKind: 'window-capture',
          sourceType: 'git_repo',
          declarations: {
            dependencies: {},
            devDependencies: { electron: '^35.0.0' },
            scripts: { dev: 'electron .', build: 'electron-builder' },
          },
        }),
        files: [
          { relativePath: 'package.json', content: '{"name":"{{projectSlug}}","scripts":{"dev":"electron .","build":"electron-builder"}}' },
          { relativePath: 'main.js', content: '// Electron entry for {{projectName}}\n' },
        ],
      };
    },
  };
  resolverRegistry.register(electronResolver);

  // 模拟未来新增的 Godot 游戏探测器
  const detectorRegistry = new ProjectDetectorRegistry();
  detectorRegistry.register({
    id: 'godot-game',
    priority: 120,
    detect(ctx) {
      if (!ctx.topLevelFiles.includes('project.godot')) return null;
      return {
        detectorId: 'godot-game',
        projectType: 'game',
        framework: 'godot-4',
        adapter: 'godot-engine',
        role: 'game',
        previewKind: 'window-capture',
        packageManager: 'none',
        commands: {},
        confidence: 0.99,
        reason: '检测到 project.godot',
      };
    },
  });

  const app = buildApp({
    env: {
      DAEX_ALLOW_NO_AUTH: '1',
      LOG_LEVEL: 'silent',
      DAEX_DB_PATH: join(root, 'ext.db'),
    },
    studioScaffolder: {
      allowedRoots: [root],
      envExecTool: createOkEnvMock(),
      resolverRegistry,
      detectorRegistry,
    },
  });
  t.after(async () => {
    await app.close();
  });

  const electronDir = resolve(root, 'my-electron-app');
  const res = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/from-template',
    payload: {
      projectName: 'My Electron App',
      targetDir: electronDir,
      source: { sourceType: 'git_repo', repoUrl: 'https://gitee.com/example/electron-starter.git' },
      initGit: false,
      designPresetId: null,
    },
  });
  assert.equal(res.statusCode, 201);
  const cfg = parseStudioProjectYaml(readFileSync(join(electronDir, '.daxe', 'project.yaml'), 'utf8'));
  assert.equal(cfg.project.type, 'app');
  assert.equal(cfg.platforms[0]?.target, 'desktop');
  assert.equal(cfg.services[0]?.adapter, 'electron-app');
  assert.equal(cfg.preview.kind, 'window-capture');

  const godotDir = join(root, 'my-godot-game');
  mkdirSync(godotDir, { recursive: true });
  writeFileSync(join(godotDir, 'project.godot'), '[application]\nconfig/name="Demo"\n', 'utf8');
  const godotRes = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/import',
    payload: { dirPath: godotDir },
  });
  assert.equal(godotRes.statusCode, 201);
  assert.equal(godotRes.json().detected.adapter, 'godot-engine');
  assert.equal(godotRes.json().detected.previewKind, 'window-capture');
});

test('回归：rootPath 解析器契约（直接目录 / template.json+filesRoot / 符号链接拦截与 cleanup）', async (t) => {
  const root = makeTempDir(t);

  // 场景 A：rootPath 直接包含模板文件（不返回 files 数组）
  const zipExtractedDir = join(root, 'extracted-zip');
  mkdirSync(join(zipExtractedDir, 'src'), { recursive: true });
  writeFileSync(
    join(zipExtractedDir, 'package.json'),
    JSON.stringify({ name: '{{projectSlug}}', scripts: { dev: 'vite', build: 'vite build' } }),
    'utf8',
  );
  writeFileSync(join(zipExtractedDir, 'src', 'index.ts'), "export const title = '{{projectName}}';\n", 'utf8');

  // 场景 B：rootPath 包含 template.json + files/ 子目录
  const gitClonedDir = join(root, 'cloned-git');
  mkdirSync(join(gitClonedDir, 'files', 'src'), { recursive: true });
  writeFileSync(join(gitClonedDir, 'template.json'), '{"id":"git-root-tpl"}', 'utf8');
  writeFileSync(
    join(gitClonedDir, 'files', 'package.json'),
    JSON.stringify({ name: '{{projectSlug}}', scripts: { dev: 'vite' } }),
    'utf8',
  );
  writeFileSync(join(gitClonedDir, 'files', 'src', 'main.ts'), "console.log('{{projectName}}');\n", 'utf8');

  // 场景 C：rootPath 含符号链接应被拦截，且仍触发 cleanup
  const symlinkDir = join(root, 'symlink-src');
  mkdirSync(symlinkDir, { recursive: true });
  const outsideFile = join(root, 'secret.txt');
  writeFileSync(outsideFile, 'top-secret', 'utf8');
  let symlinkCreated = false;
  try {
    symlinkSync(outsideFile, join(symlinkDir, 'leak.txt'));
    symlinkCreated = true;
  } catch {
    // Windows 未开启开发者模式可能无权建文件符号链接，降级用目录 junction
    const outsideDir = join(root, 'outside-dir');
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, join(symlinkDir, 'leak-dir'), 'junction');
    symlinkCreated = true;
  }

  let cleanupCount = 0;
  const resolverRegistry = new TemplateSourceResolverRegistry();
  resolverRegistry.register(createBuiltinTemplateResolver());
  resolverRegistry.register({
    sourceType: 'upload_zip',
    canResolve: (s) => s.sourceType === 'upload_zip',
    async resolve(ctx) {
      const archiveId = ctx.source.sourceType === 'upload_zip' ? ctx.source.archiveId : '';
      return {
        sourceType: 'upload_zip',
        manifest: TemplateManifestSchema.parse({
          id: 'zip-root-tpl',
          name: 'Zip RootPath Template',
          version: '1.0.0',
          adapter: 'vite-web',
        }),
        rootPath: archiveId === 'symlink-case' ? symlinkDir : zipExtractedDir,
        cleanup: async () => {
          cleanupCount += 1;
        },
      };
    },
  });
  resolverRegistry.register({
    sourceType: 'git_repo',
    canResolve: (s) => s.sourceType === 'git_repo',
    async resolve() {
      return {
        sourceType: 'git_repo',
        manifest: TemplateManifestSchema.parse({
          id: 'git-root-tpl',
          name: 'Git RootPath Template',
          version: '1.0.0',
          adapter: 'vite-web',
          filesRoot: 'files',
        }),
        rootPath: gitClonedDir,
        cleanup: async () => {
          cleanupCount += 1;
        },
      };
    },
  });

  const app = buildApp({
    env: { DAEX_ALLOW_NO_AUTH: '1', LOG_LEVEL: 'silent', DAEX_DB_PATH: join(root, 'rp.db') },
    studioScaffolder: { allowedRoots: [root], envExecTool: createOkEnvMock(), resolverRegistry },
  });
  t.after(async () => {
    await app.close();
  });

  // 场景 A
  const outA = join(root, 'out-zip');
  const resA = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/from-template',
    payload: {
      projectName: "Zip's App",
      targetDir: outA,
      source: { sourceType: 'upload_zip', archiveId: 'arch-ok' },
      initGit: false,
      designPresetId: null,
    },
  });
  assert.equal(resA.statusCode, 201, resA.body);
  assert.equal(readFileSync(join(outA, 'src', 'index.ts'), 'utf8'), "export const title = 'Zip\\'s App';\n");

  // 场景 B：只落盘 files/ 内容，不把 template.json 写入目标项目
  const outB = join(root, 'out-git');
  const resB = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/from-template',
    payload: {
      projectName: 'Git Root App',
      targetDir: outB,
      source: { sourceType: 'git_repo', repoUrl: 'https://gitee.com/example/git-root.git' },
      initGit: false,
      designPresetId: null,
    },
  });
  assert.equal(resB.statusCode, 201, resB.body);
  assert.ok(existsSync(join(outB, 'src', 'main.ts')));
  assert.equal(existsSync(join(outB, 'template.json')), false);

  // 场景 C：符号链接拦截
  if (symlinkCreated) {
    const outC = join(root, 'out-symlink');
    const resC = await app.inject({
      method: 'POST',
      url: '/api/studio/projects/from-template',
      payload: {
        projectName: 'Symlink Test',
        targetDir: outC,
        source: { sourceType: 'upload_zip', archiveId: 'symlink-case' },
        initGit: false,
        designPresetId: null,
      },
    });
    assert.equal(resC.statusCode, 400);
    assert.equal(resC.json().error.code, 'PATH_UNSAFE');
    assert.equal(cleanupCount, 3);
  }
});

test('回归：JWT 无团队用户可正常调用 Studio 读写接口，越权 teamId/x-daex-team 仍被拦截', async (t) => {
  const root = makeTempDir(t);
  const dbPath = join(root, 'acl.db');
  const db = openDatabase(dbPath);
  migrateDatabase(db);
  const authToken = 'studio-test-static-token';
  const authSecret = 'studio-jwt-secret-0123456789abcdef';

  // 注册一个尚未加入任何团队的真实 JWT 用户
  const auth = new AuthService(db, { secret: authSecret });
  const registered = await auth.register({
    email: 'solo-studio@example.com',
    password: 'Password123!',
    name: 'Solo User',
  });
  db.sqlite.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(registered.user.id);
  const accessToken = (
    await auth.login({ email: 'solo-studio@example.com', password: 'Password123!' })
  ).tokens.accessToken;
  assert.ok(accessToken);

  const app = buildApp({
    env: {
      AUTH_TOKEN: authToken,
      LOG_LEVEL: 'silent',
      DAEX_DB_PATH: dbPath,
    },
    auth: { secret: authSecret },
    studioScaffolder: { allowedRoots: [root], envExecTool: createOkEnvMock() },
  });
  t.after(async () => {
    await app.close();
    closeDatabase(db);
  });

  const jwtHeaders = {
    'x-daex-token': authToken,
    authorization: `Bearer ${accessToken}`,
  };

  // 无 x-daex-team：全部 Studio 读写接口可用，不再报「请先选择一个团队」
  const listRes = await app.inject({
    method: 'GET',
    url: '/api/studio/templates',
    headers: jwtHeaders,
  });
  assert.equal(listRes.statusCode, 200, listRes.body);

  const envRes = await app.inject({
    method: 'POST',
    url: '/api/studio/env/check',
    headers: jwtHeaders,
    payload: {},
  });
  assert.equal(envRes.statusCode, 200, envRes.body);

  const tplDir = join(root, 'jwt-created');
  const createRes = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/from-template',
    headers: jwtHeaders,
    payload: {
      projectName: 'Solo Studio Site',
      targetDir: tplDir,
      templateId: 'web-static-vite',
      initGit: false,
    },
  });
  assert.equal(createRes.statusCode, 201, createRes.body);

  const importRes = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/import',
    headers: jwtHeaders,
    payload: { dirPath: tplDir, dryRun: true },
  });
  assert.equal(importRes.statusCode, 200, importRes.body);

  // 携带不属于自己的 x-daex-team 头必须 403
  const badTeamHeader = await app.inject({
    method: 'POST',
    url: '/api/studio/env/check',
    headers: { ...jwtHeaders, 'x-daex-team': 'team-not-mine' },
    payload: {},
  });
  assert.equal(badTeamHeader.statusCode, 403);

  // 尝试用无权团队 createDaxeProject 必须 403
  const badTeamBody = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/from-template',
    headers: jwtHeaders,
    payload: {
      projectName: 'Cross Team',
      targetDir: join(root, 'jwt-cross-team'),
      templateId: 'web-static-vite',
      initGit: false,
      createDaxeProject: true,
      teamId: 'team-not-mine',
    },
  });
  assert.equal(badTeamBody.statusCode, 403);
});

test('回归：import 已有 .daxe/project.yaml 时保留原配置并正确落盘 daxeProjectId', async (t) => {
  const root = makeTempDir(t);
  const dbPath = join(root, 'import-link.db');
  const db = openDatabase(dbPath);
  migrateDatabase(db);
  db.sqlite
    .prepare(
      "INSERT INTO teams (id, name, key, created_at, updated_at, version) VALUES ('team-imp', 'Import Team', 'IMP', '2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z', 1)",
    )
    .run();
  db.sqlite
    .prepare(
      "INSERT INTO projects (id, name, slug, team_id) VALUES ('proj-import-1', '已关联项目', 'linked-proj', 'team-imp')",
    )
    .run();
  db.sqlite
    .prepare("INSERT INTO project_teams (project_id, team_id, is_primary) VALUES ('proj-import-1', 'team-imp', 1)")
    .run();

  const app = buildApp({
    env: { DAEX_ALLOW_NO_AUTH: '1', LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath },
    studioScaffolder: { allowedRoots: [root], envExecTool: createOkEnvMock() },
  });
  t.after(async () => {
    await app.close();
    closeDatabase(db);
  });

  const existingDir = join(root, 'existing-daxe-project');
  mkdirSync(existingDir, { recursive: true });
  writeFileSync(
    join(existingDir, 'package.json'),
    JSON.stringify({ name: 'existing-app', scripts: { dev: 'vite' }, devDependencies: { vite: '^6.0.0' } }),
    'utf8',
  );
  writeFileSync(join(existingDir, 'vite.config.ts'), 'export default { server: { port: 4321 } };\n', 'utf8');

  // 第一次导入（不关联 daxeProjectId）
  const first = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/import',
    payload: { dirPath: existingDir, designPresetId: 'dark-tech' },
  });
  assert.equal(first.statusCode, 201);
  assert.equal(
    parseStudioProjectYaml(readFileSync(join(existingDir, '.daxe', 'project.yaml'), 'utf8')).project.daxeProjectId,
    undefined,
  );

  // 第二次导入（带 daxeProjectId，overwriteConfig=false）：必须保留 port/preset 并落盘 daxeProjectId
  const second = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/import',
    payload: { dirPath: existingDir, daxeProjectId: 'proj-import-1', overwriteConfig: false },
  });
  assert.equal(second.statusCode, 201, second.body);
  assert.equal(second.json().existingConfigPreserved, true);
  assert.ok(second.json().writtenFiles.includes('.daxe/project.yaml'));

  const persisted = parseStudioProjectYaml(
    readFileSync(join(existingDir, '.daxe', 'project.yaml'), 'utf8'),
  );
  assert.equal(persisted.project.daxeProjectId, 'proj-import-1');
  assert.equal(persisted.services[0]?.port, 4321);
  assert.equal(persisted.design.presetId, 'dark-tech');
});

test('回归：package.mjs 构建新包且 prune-stage.mjs 保留 @daex/studio-templates 模板 README 与 tsconfig', (t) => {
  const repoRoot = resolve(import.meta.dirname, '../../../../../..');
  const packageScript = readFileSync(join(repoRoot, 'scripts', 'package.mjs'), 'utf8');
  assert.match(packageScript, /'@daex\/studio-core'/);
  assert.match(packageScript, /'@daex\/studio-templates'/);

  // 实跑 prune-stage.mjs 验证只裁剪普通依赖文档，不裁剪模板资产
  const root = makeTempDir(t, 'daex-prune-');
  const fakeStage = join(root, 'stage-server');
  const normalPkg = join(fakeStage, 'node_modules', 'some-lib');
  const tplFiles = join(fakeStage, 'node_modules', '@daex', 'studio-templates', 'templates', 'web-react-vite', 'files');
  const presetDir = join(fakeStage, 'node_modules', '@daex', 'studio-templates', 'design-presets', 'minimal-mono');
  mkdirSync(normalPkg, { recursive: true });
  mkdirSync(tplFiles, { recursive: true });
  mkdirSync(presetDir, { recursive: true });

  writeFileSync(join(normalPkg, 'README.md'), 'remove me', 'utf8');
  writeFileSync(join(normalPkg, 'tsconfig.json'), '{}', 'utf8');
  writeFileSync(join(normalPkg, 'index.js'), 'export {};', 'utf8');
  writeFileSync(join(tplFiles, 'README.md'), '# Template README', 'utf8');
  writeFileSync(join(tplFiles, 'tsconfig.json'), '{"compilerOptions":{}}', 'utf8');
  writeFileSync(join(presetDir, 'DESIGN.md'), '# Design', 'utf8');

  const res = spawnSync(process.execPath, [join(repoRoot, 'scripts', 'prune-stage.mjs'), fakeStage], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(existsSync(join(normalPkg, 'README.md')), false);
  assert.equal(existsSync(join(normalPkg, 'tsconfig.json')), false);
  assert.equal(existsSync(join(normalPkg, 'index.js')), true);
  assert.equal(existsSync(join(tplFiles, 'README.md')), true);
  assert.equal(existsSync(join(tplFiles, 'tsconfig.json')), true);
  assert.equal(existsSync(join(presetDir, 'DESIGN.md')), true);
});

test('回归：开启 autoResolveTargetDir 后可在非空目录自动按项目名新建子文件夹，重名自动编号且不覆盖已有文件', async (t) => {
  const root = makeTempDir(t, 'daex-studio-nonempty-');
  const app = buildApp({
    env: {
      DAEX_ALLOW_NO_AUTH: '1',
      LOG_LEVEL: 'silent',
      DAEX_DB_PATH: join(root, 'nonempty.db'),
    },
    studioScaffolder: { allowedRoots: [root], envExecTool: createOkEnvMock() },
  });
  t.after(async () => {
    await app.close();
  });

  // 场景 1：直接传入一个非空父目录，自动在其下按中文项目名新建子文件夹
  const nonEmptyParent = join(root, '已有项目集合');
  mkdirSync(nonEmptyParent, { recursive: true });
  writeFileSync(join(nonEmptyParent, 'existing.txt'), 'keep me', 'utf8');

  const res1 = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/from-template',
    payload: {
      projectName: '测试官网',
      projectSlug: 'my-web-app',
      targetDir: nonEmptyParent,
      templateId: 'web-static-vite',
      designPresetId: 'minimal-mono',
      autoResolveTargetDir: true,
      initGit: false,
      installDeps: false,
    },
  });
  assert.equal(res1.statusCode, 201, res1.body);
  const body1 = res1.json() as { targetDir: string };
  assert.equal(body1.targetDir, resolve(nonEmptyParent, '测试官网'));
  assert.equal(readFileSync(join(nonEmptyParent, 'existing.txt'), 'utf8'), 'keep me');
  assert.equal(existsSync(join(body1.targetDir, '.daxe', 'project.yaml')), true);

  // 场景 2：传入已存在且非空的同名项目目录（<parent>/测试官网），自动在同级新建 <parent>/测试官网-2
  const res2 = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/from-template',
    payload: {
      projectName: '测试官网',
      projectSlug: 'my-web-app',
      targetDir: join(nonEmptyParent, '测试官网'),
      templateId: 'web-static-vite',
      designPresetId: 'minimal-mono',
      autoResolveTargetDir: true,
      initGit: false,
      installDeps: false,
    },
  });
  assert.equal(res2.statusCode, 201, res2.body);
  const body2 = res2.json() as { targetDir: string };
  assert.equal(body2.targetDir, resolve(nonEmptyParent, '测试官网-2'));
  assert.equal(existsSync(join(body2.targetDir, '.daxe', 'project.yaml')), true);

  // 场景 3：默认（不开启 autoResolveTargetDir）依然严格拦截非空目录覆盖
  const res3 = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/from-template',
    payload: {
      projectName: '测试官网',
      targetDir: join(nonEmptyParent, '测试官网'),
      templateId: 'web-static-vite',
      designPresetId: 'minimal-mono',
      initGit: false,
      installDeps: false,
    },
  });
  assert.equal(res3.statusCode, 409);
});
