import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseStudioProjectYaml } from '@daex/studio-core';
import { StudioScaffolderService } from './index.ts';

function runPnpm(cwd: string, args: string[]): { status: number | null; output: string } {
  const isWin = process.platform === 'win32';
  const result = spawnSync(
    isWin ? 'cmd.exe' : 'pnpm',
    isWin ? ['/d', '/s', '/c', 'pnpm', ...args] : args,
    {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 300_000,
      env: { ...process.env, CI: 'true' },
    },
  );
  return {
    status: result.status,
    output: `${result.stdout ?? ''}\n${result.stderr ?? ''}`,
  };
}

test('集成测试：3 套官方 Web 模板真实生成、依赖安装、typecheck 与 vite build 零报错', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'daex-studio-build-'));
  t.after(() => {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // Windows 临时目录清理兜底
    }
  });

  const service = new StudioScaffolderService({ allowedRoots: [root] });
  t.after(() => {
    service.close();
  });

  const cases = [
    {
      templateId: 'web-react-vite',
      designPresetId: 'dark-tech',
      dir: join(root, 'react-site'),
      name: `Bob's "React" <Site> & Co`,
      variables: {
        projectTitle: `Bob's "React" <Site> & Co`,
        projectDescription: `Fast & "Modern" \\ O'Reilly Studio`,
        authorName: `D'Angelo "Dev" Team`,
      },
    },
    {
      templateId: 'web-admin-vite',
      designPresetId: 'enterprise-dense',
      dir: join(root, 'admin-site'),
      name: `O'Reilly "Admin" & Ops`,
      variables: {
        projectTitle: `O'Reilly "Admin" & Ops`,
        defaultRoute: '/records',
      },
    },
    {
      templateId: 'web-static-vite',
      designPresetId: 'warm-editorial',
      dir: join(root, 'static-site'),
      name: `Tom's <Tool> & "Fix"`,
      variables: {
        projectTitle: `Tom's <Tool> & "Fix"`,
        accentLabel: `Run "Now" & Go`,
      },
    },
  ] as const;

  for (const item of cases) {
    const scaffolded = await service.scaffoldFromTemplate({
      projectName: item.name,
      targetDir: item.dir,
      templateId: item.templateId,
      designPresetId: item.designPresetId,
      variables: { ...item.variables },
      packageManager: 'pnpm',
      allowNonEmpty: false,
      checkEnv: true,
      initGit: false,
      installDeps: true,
      asyncInstall: false,
      createDaxeProject: false,
      writeProjectMemory: false,
    });

    assert.equal(scaffolded.install && 'ok' in scaffolded.install && scaffolded.install.ok, true, `${item.templateId} 依赖安装失败`);
    const config = parseStudioProjectYaml(readFileSync(join(item.dir, '.daxe', 'project.yaml'), 'utf8'));
    assert.equal(config.project.templateId, item.templateId);
    assert.equal(config.design.presetId, item.designPresetId);

    const typecheckRes = runPnpm(item.dir, ['run', 'typecheck']);
    assert.equal(typecheckRes.status, 0, `${item.templateId} typecheck 失败：\n${typecheckRes.output}`);

    const buildRes = runPnpm(item.dir, ['run', 'build']);
    assert.equal(buildRes.status, 0, `${item.templateId} vite build 失败：\n${buildRes.output}`);
    assert.ok(existsSync(join(item.dir, 'dist', 'index.html')), `${item.templateId} 未生成 dist/index.html`);
  }
});
