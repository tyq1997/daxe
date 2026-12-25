import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';

function tempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 });
    } catch {
      /* ignore Windows lock */
    }
  });
  return dir;
}

test('API：部署配置默认选择本地、本地静态部署启停与目录导出 + 代码仓库绑定与一键提交推送', async (t) => {
  const root = tempDir(t, 'daex-studio-deploy-repo-');
  const workspace = join(root, 'site');
  const distDir = join(workspace, 'dist');
  const exportDir = join(root, 'exported-site');
  const bareRemote = join(root, 'remote.git');
  mkdirSync(distDir, { recursive: true });
  mkdirSync(bareRemote, { recursive: true });
  writeFileSync(join(distDir, 'index.html'), '<!doctype html><h1>Hello Studio Deploy</h1>', 'utf8');
  writeFileSync(join(workspace, 'README.md'), '# Demo Site\n', 'utf8');
  execFileSync('git', ['init', '--bare', '-q'], { cwd: bareRemote, windowsHide: true });

  const app = buildApp({
    env: {
      DAEX_ALLOW_NO_AUTH: '1',
      LOG_LEVEL: 'silent',
      DAEX_DB_PATH: join(root, 'deploy.db'),
    },
  });
  t.after(async () => {
    await app.close();
  });

  // 注册 Studio 项目
  const regRes = await app.inject({
    method: 'POST',
    url: '/api/studio/projects',
    payload: { workspacePath: workspace, name: '部署测试站点', upsert: true },
  });
  assert.equal(regRes.statusCode, 201, regRes.body);
  const projectId = (regRes.json() as { id: string }).id;

  // 1. 默认部署模式应为 local
  const getDeploy = await app.inject({ method: 'GET', url: `/api/studio/projects/${projectId}/deploy` });
  assert.equal(getDeploy.statusCode, 200);
  assert.equal(getDeploy.json().config.mode, 'local');
  assert.equal(getDeploy.json().localRuntime, null);

  // 2. 更新配置并执行本地部署（不运行 build，直接托管 dist 并导出到 exportDir）
  const putDeploy = await app.inject({
    method: 'PUT',
    url: `/api/studio/projects/${projectId}/deploy`,
    payload: {
      mode: 'local',
      buildBeforeDeploy: false,
      outputDir: 'dist',
      local: { host: '127.0.0.1', port: 0, exportDir },
    },
  });
  assert.equal(putDeploy.statusCode, 200, putDeploy.body);
  assert.equal(existsSync(join(workspace, '.daxe', 'studio-deploy.local.json')), true);
  assert.match(readFileSync(join(workspace, '.gitignore'), 'utf8'), /\.daxe\/\*\.local\.json/);

  const runDeploy = await app.inject({
    method: 'POST',
    url: `/api/studio/projects/${projectId}/deploy/run`,
    payload: {},
  });
  assert.equal(runDeploy.statusCode, 200, runDeploy.body);
  const runBody = runDeploy.json() as {
    record: { ok: boolean; url?: string; exportDir?: string };
    state: { localRuntime: { running: boolean; url: string } | null; history: unknown[] };
  };
  assert.equal(runBody.record.ok, true);
  assert.ok(runBody.state.localRuntime?.running);
  assert.equal(existsSync(join(exportDir, 'index.html')), true);

  // 实际请求本地部署地址确认可访问
  const httpRes = await fetch(runBody.state.localRuntime!.url);
  assert.equal(httpRes.status, 200);
  assert.match(await httpRes.text(), /Hello Studio Deploy/);

  // 停止本地部署服务
  const stopDeploy = await app.inject({
    method: 'POST',
    url: `/api/studio/projects/${projectId}/deploy/stop`,
    payload: {},
  });
  assert.equal(stopDeploy.statusCode, 200);
  assert.equal(stopDeploy.json().localRuntime, null);

  // 3. 代码仓库：配置本地 bare remote 并一键提交推送
  const putRepo = await app.inject({
    method: 'PUT',
    url: `/api/studio/projects/${projectId}/repo`,
    payload: {
      remoteName: 'origin',
      remoteUrl: bareRemote,
      branch: 'main',
      userName: 'Studio Tester',
      userEmail: 'tester@daxe.local',
      defaultCommitMessage: 'chore: initial studio push',
      initIfMissing: true,
    },
  });
  assert.equal(putRepo.statusCode, 200, putRepo.body);
  assert.equal(putRepo.json().isGitRepo, true);
  assert.equal(putRepo.json().remoteUrl, bareRemote);

  const pushRes = await app.inject({
    method: 'POST',
    url: `/api/studio/projects/${projectId}/repo/push`,
    payload: { commitMessage: 'feat: first one-click push' },
  });
  assert.equal(pushRes.statusCode, 200, pushRes.body);
  const pushJson = pushRes.json() as { ok: boolean; committed: boolean; pushed: boolean; commitSha?: string };
  assert.equal(pushJson.ok, true);
  assert.equal(pushJson.committed, true);
  assert.equal(pushJson.pushed, true);
  assert.ok(pushJson.commitSha);

  // 校验 bare 仓库已收到提交，且不包含敏感本地部署配置文件
  const remoteFiles = execFileSync('git', ['ls-tree', '-r', '--name-only', 'main'], {
    cwd: bareRemote,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.match(remoteFiles, /README\.md/);
  assert.doesNotMatch(remoteFiles, /studio-deploy\.local\.json/);
});

test('API：子目录 Studio 项目仅统计本目录 Git 改动，推送后 dirtyCount 归零', async (t) => {
  const root = tempDir(t, 'daex-studio-monorepo-status-');
  const monorepo = join(root, 'repo');
  const webDir = join(monorepo, 'apps', 'web');
  const serverDir = join(monorepo, 'apps', 'server');
  const bareRemote = join(root, 'remote.git');
  mkdirSync(webDir, { recursive: true });
  mkdirSync(serverDir, { recursive: true });
  mkdirSync(bareRemote, { recursive: true });

  execFileSync('git', ['init', '-b', 'main', '-q'], { cwd: monorepo, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: monorepo, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'tester@daxe.local'], { cwd: monorepo, windowsHide: true });
  execFileSync('git', ['init', '--bare', '-q'], { cwd: bareRemote, windowsHide: true });

  writeFileSync(join(webDir, 'index.html'), '<h1>v1</h1>', 'utf8');
  writeFileSync(join(serverDir, 'outside.ts'), 'export const a = 1;\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: monorepo, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init', '-q'], { cwd: monorepo, windowsHide: true });
  execFileSync('git', ['remote', 'add', 'origin', bareRemote], { cwd: monorepo, windowsHide: true });

  // Modify both inside apps/web and outside apps/server
  writeFileSync(join(webDir, 'index.html'), '<h1>v2</h1>', 'utf8');
  writeFileSync(join(serverDir, 'outside.ts'), 'export const a = 2;\n', 'utf8');

  const app = buildApp({
    env: {
      DAEX_ALLOW_NO_AUTH: '1',
      LOG_LEVEL: 'silent',
      DAEX_DB_PATH: join(root, 'mono.db'),
    },
  });
  t.after(async () => {
    await app.close();
  });

  const regRes = await app.inject({
    method: 'POST',
    url: '/api/studio/projects',
    payload: { workspacePath: webDir, name: 'Monorepo Web', upsert: true },
  });
  assert.equal(regRes.statusCode, 201, regRes.body);
  const projectId = (regRes.json() as { id: string }).id;

  // GET repo status must only count apps/web changes (not apps/server/outside.ts)
  const statusRes = await app.inject({ method: 'GET', url: `/api/studio/projects/${projectId}/repo` });
  assert.equal(statusRes.statusCode, 200, statusRes.body);
  const before = statusRes.json() as { dirtyCount: number; changedFiles: Array<{ path: string }> };
  assert.equal(before.dirtyCount, 1);
  assert.equal(before.changedFiles.length, 1);
  assert.match(before.changedFiles[0]!.path, /apps\/web\/index\.html/);

  // Push commits only apps/web and returns dirtyCount === 0
  const pushRes = await app.inject({
    method: 'POST',
    url: `/api/studio/projects/${projectId}/repo/push`,
    payload: { commitMessage: 'update web', branch: 'main' },
  });
  assert.equal(pushRes.statusCode, 200, pushRes.body);
  const pushed = pushRes.json() as {
    ok: boolean;
    committed: boolean;
    pushed: boolean;
    status: { dirtyCount: number; changedFiles: Array<{ path: string }> };
  };
  assert.equal(pushed.ok, true);
  assert.equal(pushed.committed, true);
  assert.equal(pushed.pushed, true);
  assert.equal(pushed.status.dirtyCount, 0);
  assert.equal(pushed.status.changedFiles.length, 0);
});
