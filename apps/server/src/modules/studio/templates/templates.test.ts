import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import JSZip from 'jszip';
import { buildApp } from '../../../app.ts';
import {
  collectGitRepoFiles,
  isSensitiveTemplatePath,
  parseZipArchive,
  TEMPLATE_ARCHIVE_LIMITS,
  TemplateArchiveError,
  TemplateFromGitBodySchema,
  TemplateFromProjectBodySchema,
} from './index.ts';
import { readLocalTemplateDirectory } from './security.ts';

function makeTempDir(t: TestContext, prefix = 'daex-studio-s9-'): string {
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

async function makeZip(entries: Record<string, string | Buffer>, options: { symlink?: string; unix?: boolean } = {}): Promise<Buffer> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(entries)) {
    zip.file(name, content);
  }
  if (options.symlink) {
    zip.file(options.symlink, 'target', { unixPermissions: 0o120777 });
  }
  const platform = options.symlink ? 'UNIX' : 'DOS';
  return zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    platform,
  } as JSZip.JSZipGeneratorOptions<'nodebuffer'>);
}

function webEntries(extra: Record<string, string> = {}): Record<string, string> {
  return {
    'package.json': JSON.stringify({
      name: 'custom-web-demo',
      version: '1.2.3',
      scripts: { dev: 'vite', build: 'vite build' },
      dependencies: { react: '^19.0.0' },
      devDependencies: { vite: '^6.0.0', typescript: '^5.6.0' },
    }),
    'index.html': '<!doctype html><html><body><div id="app"></div></body></html>',
    'src/main.ts': 'document.querySelector("#app")!.textContent = "hello";\n',
    'README.md': '# Demo template\n',
    ...extra,
  };
}

const NO_AUTH_ENV = {
  DAEX_ALLOW_NO_AUTH: '1',
  LOG_LEVEL: 'silent',
} as const;

test('ZIP 安全防线：Zip Slip / 绝对路径 / 符号链接 / 体积上限 / 敏感文件强制过滤', async () => {
  // Zip Slip：JSZip 自身会清洗 `../`，因此必须在 loadAsync 之前直接检查原始中央目录条目名。
  const slipZip = await makeZip({ '../escape.txt': 'pwned', 'index.html': '<h1>ok</h1>' });
  await assert.rejects(
    () => parseZipArchive(slipZip),
    (error: unknown) =>
      error instanceof TemplateArchiveError && error.code === 'PATH_UNSAFE',
  );

  const absoluteZip = await makeZip({ '/etc/passwd': 'root:x:0:0', 'index.html': 'ok' });
  await assert.rejects(
    () => parseZipArchive(absoluteZip),
    (error: unknown) =>
      error instanceof TemplateArchiveError && error.code === 'PATH_UNSAFE',
  );

  const windowsZip = await makeZip({ 'C:\\evil\\x.txt': 'x', 'index.html': 'ok' });
  await assert.rejects(
    () => parseZipArchive(windowsZip),
    (error: unknown) =>
      error instanceof TemplateArchiveError && error.code === 'PATH_UNSAFE',
  );

  const symlinkZip = await makeZip({ 'index.html': 'ok' }, { symlink: 'link-to-secret' });
  await assert.rejects(
    () => parseZipArchive(symlinkZip),
    (error: unknown) =>
      error instanceof TemplateArchiveError && error.code === 'SYMLINK_FORBIDDEN',
  );

  const sensitiveZip = await makeZip(
    webEntries({
      '.env': 'DATABASE_URL=postgres://user:pass@host/db',
      '.env.production': 'SECRET=1',
      'config/.env.local': 'TOKEN=abc',
      'id_rsa': 'not even a real key but named like one',
      'certs/server.pem': '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----',
      'secrets/leak.txt': '-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----',
      '.npmrc': '//registry.npmjs.org/:_authToken=secret',
      'node_modules/pkg/index.js': 'module.exports = 1;',
      '.git/config': '[core]',
    }),
  );
  const parsed = await parseZipArchive(sensitiveZip);
  assert.deepEqual([...parsed.files.keys()].sort(), [
    'README.md',
    'index.html',
    'package.json',
    'src/main.ts',
  ]);
  for (const expected of ['.env', '.env.production', 'config/.env.local', 'id_rsa', 'certs/server.pem', 'secrets/leak.txt', '.npmrc']) {
    assert.ok(parsed.filtered.includes(expected), `应过滤敏感文件 ${expected}`);
  }
  assert.ok(parsed.filtered.some((item) => item.startsWith('node_modules')));
  assert.ok(isSensitiveTemplatePath('.env.local'));
  assert.ok(isSensitiveTemplatePath('id_ed25519'));
  assert.ok(!isSensitiveTemplatePath('src/main.ts'));

  const huge = await makeZip({ 'index.html': '<h1>' + 'x'.repeat(120) + '</h1>' });
  await assert.rejects(
    () => parseZipArchive(huge, { ...TEMPLATE_ARCHIVE_LIMITS, maxFileBytes: 64 }),
    (error: unknown) =>
      error instanceof TemplateArchiveError && error.code === 'ARCHIVE_TOO_LARGE',
  );
  await assert.rejects(
    () => parseZipArchive(huge, { ...TEMPLATE_ARCHIVE_LIMITS, maxArchiveBytes: 16 }),
    (error: unknown) =>
      error instanceof TemplateArchiveError && error.code === 'ARCHIVE_TOO_LARGE',
  );
  await assert.rejects(
    () => parseZipArchive(Buffer.from('not a zip file')),
    (error: unknown) =>
      error instanceof TemplateArchiveError && error.code === 'INVALID_ARCHIVE',
  );
});

test('兼容入口：multipart/form-data 上传 ZIP 与 from-project/from-git 字段别名', async (t) => {
  assert.equal(
    TemplateFromProjectBodySchema.safeParse({ dirPath: 'C:\\work\\demo' }).success,
    true,
  );
  assert.equal(TemplateFromProjectBodySchema.safeParse({}).success, false);
  const gitAlias = TemplateFromGitBodySchema.safeParse({
    url: 'https://github.com/example/demo.git',
    branch: 'main',
    dir: 'apps/site',
  });
  assert.equal(gitAlias.success, true);
  if (gitAlias.success) {
    assert.equal(gitAlias.data.url, 'https://github.com/example/demo.git');
    assert.equal(gitAlias.data.branch, 'main');
  }
  assert.equal(TemplateFromGitBodySchema.safeParse({}).success, false);

  const root = makeTempDir(t);
  const app = buildApp({
    env: { ...NO_AUTH_ENV, LOG_LEVEL: 'silent', DAEX_DB_PATH: join(root, 'multipart.db') },
    studioScaffolder: { allowedRoots: [root] },
    studioTemplates: { storageDir: join(root, 'multipart-store') },
  });
  t.after(async () => {
    await app.close();
  });
  const zip = await makeZip(webEntries({ 'src/main.ts': 'console.log("multipart");\n' }));
  const boundary = '----DaexFormBoundary7MA4YWxkTrZu0gW';
  const parts: Buffer[] = [];
  const textPart = (name: string, value: string) => {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        'utf8',
      ),
    );
  };
  textPart('name', 'Multipart Web Template');
  textPart('visibility', 'public');
  textPart('tags', 'multipart,web');
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="multipart-web.zip"\r\nContent-Type: application/zip\r\n\r\n`,
      'utf8',
    ),
  );
  parts.push(zip);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  const payload = Buffer.concat(parts);

  const res = await app.inject({
    method: 'POST',
    url: '/api/studio/templates/upload',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload,
  });
  assert.equal(res.statusCode, 201, res.body);
  const body = res.json() as { template: { id: string; name: string; sourceType: string; files: string[]; tags: string[] } };
  assert.equal(body.template.id, 'multipart-web-template');
  assert.equal(body.template.name, 'Multipart Web Template');
  assert.equal(body.template.sourceType, 'upload_zip');
  assert.deepEqual(body.template.tags, ['multipart', 'web']);
  assert.ok(body.template.files.includes('src/main.ts'));
});

test('集成：ZIP 上传（自动探测 template.json）→ 市场详情 → 一键新建；另存为模板剥离敏感文件后可再次建站', async (t) => {
  const root = makeTempDir(t);
  const app = buildApp({
    env: { ...NO_AUTH_ENV, DAEX_DB_PATH: join(root, 'test.db') },
    studioScaffolder: { allowedRoots: [root] },
    studioTemplates: { storageDir: join(root, 'template-store') },
  });
  t.after(async () => {
    await app.close();
  });

  // 1. 上传缺失 template.json 的 ZIP → 自动探测
  const zip = await makeZip(webEntries({ '.env': 'SHOULD_NEVER_LEAK=1', 'id_rsa': 'secret', 'node_modules/a/index.js': 'x' }));
  const uploadRes = await app.inject({
    method: 'POST',
    url: '/api/studio/templates/upload',
    payload: {
      fileName: 'my-team-web.zip',
      contentBase64: zip.toString('base64'),
      name: 'My Team Web',
      description: '团队自定义模板',
      tags: ['custom', 'web'],
      visibility: 'private',
      category: 'landing',
    },
  });
  assert.equal(uploadRes.statusCode, 201, uploadRes.body);
  const uploaded = uploadRes.json() as {
    template: {
      id: string;
      sourceType: string;
      visibility: string;
      files: string[];
      versions: Array<{ version: string; source: { sourceType: string } }>;
      declarations: { dependencies: Record<string, string>; scripts: Record<string, string> };
      fileTree: Array<{ name: string }>;
      manifest: { id: string; filesRoot: string; version: string; adapter: string };
    };
    filteredFiles: string[];
    warnings: string[];
  };
  const templateId = uploaded.template.id;
  assert.equal(templateId, 'my-team-web');
  assert.equal(uploaded.template.sourceType, 'upload_zip');
  assert.equal(uploaded.template.manifest.adapter, 'vite-web');
  assert.equal(uploaded.template.manifest.filesRoot, '.');
  assert.deepEqual(
    [...uploaded.template.files].sort(),
    ['README.md', 'index.html', 'package.json', 'src/main.ts'],
  );
  assert.ok(uploaded.filteredFiles.includes('.env'));
  assert.ok(uploaded.filteredFiles.includes('id_rsa'));
  assert.ok(uploaded.filteredFiles.some((item) => item.startsWith('node_modules')));
  assert.equal(uploaded.template.declarations.dependencies.react, '^19.0.0');
  assert.equal(uploaded.template.declarations.scripts.build, 'vite build');
  assert.equal(uploaded.template.versions.length, 1);
  assert.equal(uploaded.template.versions[0]?.source.sourceType, 'upload_zip');
  assert.ok(uploaded.template.fileTree.some((node) => node.name === 'src'));
  assert.equal(uploaded.template.visibility, 'private');

  // 2. 列表筛选 / 详情
  const listRes = await app.inject({
    method: 'GET',
    url: '/api/studio/templates?tag=custom&sourceType=upload_zip&q=team%20web&projectType=web&sort=recent',
  });
  assert.equal(listRes.statusCode, 200, listRes.body);
  const listed = listRes.json() as { items: Array<{ id: string }>; total: number };
  assert.ok(listed.items.some((item) => item.id === templateId));
  assert.ok(listed.total >= 1);

  const detailRes = await app.inject({ method: 'GET', url: `/api/studio/templates/${templateId}` });
  assert.equal(detailRes.statusCode, 200, detailRes.body);
  const detail = detailRes.json() as {
    id: string;
    files: string[];
    versions: unknown[];
    variables: unknown[];
    declarations: unknown;
    usageCount: number;
  };
  assert.equal(detail.id, templateId);
  assert.ok(detail.files.includes('src/main.ts'));
  assert.equal(detail.versions.length, 1);
  assert.ok(Array.isArray(detail.variables));
  assert.ok(detail.declarations);
  assert.equal(detail.usageCount, 0);

  // 3. 使用上传模板一键新建
  const createdDir = join(root, 'created-from-upload');
  const createRes = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/from-template',
    payload: {
      projectName: 'Uploaded Template Site',
      targetDir: createdDir,
      templateId,
      initGit: false,
      checkEnv: false,
      installDeps: false,
      writeProjectMemory: false,
    },
  });
  assert.equal(createRes.statusCode, 201, createRes.body);
  assert.equal(readFileSync(join(createdDir, 'index.html'), 'utf8').includes('id="app"'), true);
  assert.equal(existsSync(join(createdDir, 'src/main.ts')), true);
  assert.equal(existsSync(join(createdDir, '.env')), false, '过滤后的 .env 不得被写入新项目');
  assert.equal(existsSync(join(createdDir, 'node_modules')), false);
  assert.ok(existsSync(join(createdDir, '.daxe/project.yaml')));
  const configYaml = readFileSync(join(createdDir, '.daxe/project.yaml'), 'utf8');
  assert.ok(configYaml.includes(templateId));
  const afterUse = (await app.inject({ method: 'GET', url: `/api/studio/templates/${templateId}` })).json() as {
    usageCount: number;
  };
  assert.equal(afterUse.usageCount, 1, '使用模板建站后 usageCount 应 +1');

  // 4. 另存为模板：自动剥离 node_modules/.git/.env/私钥
  const sourceDir = join(root, 'existing-project');
  mkdirSync(join(sourceDir, 'node_modules/pkg'), { recursive: true });
  mkdirSync(join(sourceDir, '.git'), { recursive: true });
  mkdirSync(join(sourceDir, 'src'), { recursive: true });
  writeFileSync(join(sourceDir, 'package.json'), JSON.stringify({ name: 'existing-web', scripts: { dev: 'vite', build: 'vite build' }, devDependencies: { vite: '^6.0.0' } }));
  writeFileSync(join(sourceDir, 'index.html'), '<!doctype html><html><body><h1>Existing Site</h1></body></html>');
  writeFileSync(join(sourceDir, 'src/main.ts'), 'console.log("existing");\n');
  writeFileSync(join(sourceDir, 'node_modules/pkg/index.js'), 'module.exports = 1;');
  writeFileSync(join(sourceDir, '.git/config'), '[core]');
  writeFileSync(join(sourceDir, '.env'), 'API_KEY=super-secret');
  writeFileSync(join(sourceDir, '.env.local'), 'API_KEY=super-secret-local');
  writeFileSync(join(sourceDir, 'id_rsa'), '-----BEGIN OPENSSH PRIVATE KEY-----\nabc');
  writeFileSync(join(sourceDir, 'private.key'), 'secret key body');

  const saveRes = await app.inject({
    method: 'POST',
    url: '/api/studio/templates/from-project',
    payload: {
      sourcePath: sourceDir,
      name: 'Saved Existing Site',
      tags: ['saved'],
      visibility: 'private',
    },
  });
  assert.equal(saveRes.statusCode, 201, saveRes.body);
  const saved = saveRes.json() as {
    template: { id: string; sourceType: string; files: string[]; versions: Array<{ source: { sourceType: string } }> };
    filteredFiles: string[];
  };
  const savedId = saved.template.id;
  assert.equal(saved.template.sourceType, 'local_project');
  assert.equal(saved.template.versions[0]?.source.sourceType, 'local_project');
  assert.ok(saved.template.files.includes('index.html'));
  for (const file of saved.template.files) {
    assert.ok(!file.startsWith('node_modules'), '导出模板不得包含 node_modules');
    assert.ok(!file.startsWith('.git/'), '导出模板不得包含 .git');
    assert.ok(!file.includes('.env'), '导出模板不得包含 .env*');
    assert.ok(!/id_rsa|\.key$/i.test(file), '导出模板不得包含私钥');
  }
  assert.ok(saved.filteredFiles.some((item) => item.startsWith('node_modules')));

  const recreatedDir = join(root, 'created-from-saved');
  const recreateRes = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/from-template',
    payload: {
      projectName: 'Recreated From Saved',
      targetDir: recreatedDir,
      templateId: savedId,
      initGit: false,
      checkEnv: false,
      installDeps: false,
      writeProjectMemory: false,
    },
  });
  assert.equal(recreateRes.statusCode, 201, recreateRes.body);
  assert.equal(readFileSync(join(recreatedDir, 'index.html'), 'utf8').includes('Existing Site'), true);
  for (const forbidden of ['.env', '.env.local', 'id_rsa', 'private.key', 'node_modules', '.git']) {
    assert.equal(existsSync(join(recreatedDir, forbidden)), false, `新项目不应包含 ${forbidden}`);
  }
});

test('集成：Git 登记（子目录/分支）→ 建站；真实本地 Git 仓库浅克隆路径也验证', async (t) => {
  const root = makeTempDir(t);
  // 真实 Git 仓库（本地路径仅用于测试 collectGitRepoFiles 的浅克隆能力）
  const repoDir = join(root, 'real-repo');
  mkdirSync(join(repoDir, 'apps/site/src'), { recursive: true });
  writeFileSync(join(repoDir, 'apps/site/package.json'), JSON.stringify({ name: 'git-site', scripts: { dev: 'vite', build: 'vite build' }, devDependencies: { vite: '^6.0.0' } }));
  writeFileSync(join(repoDir, 'apps/site/index.html'), '<!doctype html><html><body>git</body></html>');
  writeFileSync(join(repoDir, 'apps/site/src/main.ts'), 'console.log("git");\n');
  writeFileSync(join(repoDir, 'apps/site/.env'), 'SECRET=1');
  writeFileSync(join(repoDir, 'apps/site/id_ed25519'), 'secret');
  const git = (args: string[]) => {
    const res = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8' });
    assert.equal(res.status, 0, `git ${args.join(' ')} 失败：${res.stderr} ${res.stdout}`);
  };
  git(['init', '--quiet']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Studio Test']);
  git(['add', '-A']);
  git(['commit', '--quiet', '-m', 'init']);
  git(['checkout', '--quiet', '-b', 'feature/template']);

  const collected = await collectGitRepoFiles({
    repoUrl: repoDir,
    ref: 'feature/template',
    subdir: 'apps/site',
  });
  assert.deepEqual([...collected.files.keys()].sort(), ['index.html', 'package.json', 'src/main.ts']);
  assert.ok(collected.filtered.includes('.env'));
  assert.ok(collected.filtered.includes('id_ed25519'));

  // API 层：注入 git runner（避免测试访问真实外网），验证登记、权限与建站
  const gitFixture = join(root, 'git-fixture');
  mkdirSync(join(gitFixture, 'templates/demo'), { recursive: true });
  writeFileSync(join(gitFixture, 'templates/demo/package.json'), JSON.stringify({ name: 'git-demo', scripts: { dev: 'vite', build: 'vite build' }, devDependencies: { vite: '^6.0.0' } }));
  writeFileSync(join(gitFixture, 'templates/demo/index.html'), '<!doctype html><html><body>from git</body></html>');
  writeFileSync(join(gitFixture, 'templates/demo/.env'), 'DO_NOT_LEAK=1');

  const app = buildApp({
    env: { ...NO_AUTH_ENV, DAEX_LOG: 'silent', LOG_LEVEL: 'silent', DAEX_DB_PATH: join(root, 'git.db') },
    studioScaffolder: { allowedRoots: [root] },
    studioTemplates: {
      storageDir: join(root, 'git-store'),
      gitCloneRunner: async ({ subdir }) => {
        const parsed = readLocalTemplateDirectory(join(gitFixture, subdir ?? ''));
        return parsed;
      },
    },
  });
  t.after(async () => {
    await app.close();
  });

  const gitRes = await app.inject({
    method: 'POST',
    url: '/api/studio/templates/from-git',
    payload: {
      repoUrl: 'https://github.com/example/demo-templates.git',
      ref: 'v1.0.0',
      subdir: 'templates/demo',
      name: 'Git Demo Template',
      visibility: 'private',
    },
  });
  assert.equal(gitRes.statusCode, 201, gitRes.body);
  const gitTemplate = gitRes.json() as {
    template: { id: string; sourceType: string; files: string[]; versions: Array<{ source: Record<string, unknown> }> };
    filteredFiles: string[];
  };
  assert.equal(gitTemplate.template.sourceType, 'git_repo');
  assert.equal(
    (gitTemplate.template.versions[0]?.source as { repoUrl?: string }).repoUrl,
    'https://github.com/example/demo-templates.git',
  );
  assert.equal((gitTemplate.template.versions[0]?.source as { subdir?: string }).subdir, 'templates/demo');
  assert.equal((gitTemplate.template.versions[0]?.source as { ref?: string }).ref, 'v1.0.0');
  assert.ok(gitTemplate.filteredFiles.includes('.env'));
  assert.ok(!gitTemplate.template.files.includes('.env'));

  const targetDir = join(root, 'git-created');
  const createRes = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/from-template',
    payload: {
      projectName: 'Git Created Site',
      targetDir,
      templateId: gitTemplate.template.id,
      initGit: false,
      checkEnv: false,
      installDeps: false,
      writeProjectMemory: false,
    },
  });
  assert.equal(createRes.statusCode, 201, createRes.body);
  assert.ok(readFileSync(join(targetDir, 'index.html'), 'utf8').includes('from git'));
  assert.equal(existsSync(join(targetDir, '.env')), false);

  // 非法 repoUrl 被 Zod 拦截
  const badGit = await app.inject({
    method: 'POST',
    url: '/api/studio/templates/from-git',
    payload: { repoUrl: 'file:///etc/passwd' },
  });
  assert.equal(badGit.statusCode, 400);
  // 路径穿越 subdir 同样被拦截
  const badSubdir = await app.inject({
    method: 'POST',
    url: '/api/studio/templates/from-git',
    payload: { repoUrl: 'https://github.com/example/demo.git', subdir: '../secret' },
  });
  assert.equal(badSubdir.statusCode, 400);
});

async function startRegistryServer(
  t: TestContext,
  routes: Record<string, { contentType: string; body: Buffer | string }>,
): Promise<{ server: Server; baseUrl: string; hits: Record<string, number> }> {
  const hits: Record<string, number> = {};
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    hits[path] = (hits[path] ?? 0) + 1;
    const route = routes[path];
    if (!route) {
      res.statusCode = 404;
      res.end('not found');
      return;
    }
    res.setHeader('content-type', route.contentType);
    res.end(route.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { server, baseUrl: `http://127.0.0.1:${address.port}`, hits };
}

test('集成：订阅本地 mock registry.json（templates[] 与 shadcn items[]）→ 同步幂等 → 远程模板可建站', async (t) => {
  const root = makeTempDir(t);
  const remoteZip = await makeZip(
    webEntries({
      '.env': 'REMOTE_SECRET=1',
      'src/main.ts': 'document.querySelector("#app")!.textContent = "remote template";\n',
    }),
  );
  const shadcnItem = {
    name: 'shadcn-landing',
    files: [
      { path: 'package.json', content: JSON.stringify({ name: 'shadcn-landing', scripts: { dev: 'vite', build: 'vite build' }, devDependencies: { vite: '^6.0.0' } }) },
      { path: 'index.html', content: '<!doctype html><html><body>shadcn item template</body></html>' },
      { path: 'src/App.tsx', content: 'export default function App() { return <h1>Shadcn</h1>; }\n' },
      { path: '.env', content: 'SHADCN_SECRET=1' },
    ],
  };
  const registryIndex = {
    name: 'Local Test Registry',
    description: 'mock external registry',
    templates: [
      {
        id: 'remote-demo',
        name: 'Remote Demo Template',
        description: '从远程 registry 同步的模板',
        version: '2.1.0',
        projectType: 'web',
        tags: ['remote', 'demo'],
        downloadUrl: '/files/remote-demo.zip',
      },
    ],
  };
  const shadcnIndex = {
    name: 'Shadcn Style Registry',
    items: [
      {
        name: 'shadcn-landing',
        title: 'Shadcn Landing',
        description: 'shadcn-style items[] 索引',
        manifestUrl: '/files/shadcn-item.json',
      },
    ],
  };
  const { baseUrl, hits } = await startRegistryServer(t, {
    '/registry.json': { contentType: 'application/json', body: JSON.stringify(registryIndex) },
    '/shadcn.json': { contentType: 'application/json', body: JSON.stringify(shadcnIndex) },
    '/files/remote-demo.zip': { contentType: 'application/zip', body: remoteZip },
    '/files/shadcn-item.json': { contentType: 'application/json', body: JSON.stringify(shadcnItem) },
  });

  const app = buildApp({
    env: { ...NO_AUTH_ENV, LOG_LEVEL: 'silent', DAEX_DB_PATH: join(root, 'registry.db') },
    studioScaffolder: { allowedRoots: [root] },
    studioTemplates: { storageDir: join(root, 'registry-store') },
  });
  t.after(async () => {
    await app.close();
  });

  const createRes = await app.inject({
    method: 'POST',
    url: '/api/studio/registries',
    payload: { name: 'Company Registry', url: `${baseUrl}/registry.json`, description: '团队共享源', visibility: 'private' },
  });
  assert.equal(createRes.statusCode, 201, createRes.body);
  const registry = createRes.json() as { id: string; name: string; templateCount: number; canManage: boolean };
  assert.equal(registry.name, 'Company Registry');
  assert.equal(registry.canManage, true);
  assert.equal(registry.templateCount, 0);

  const syncRes = await app.inject({ method: 'POST', url: `/api/studio/registries/${registry.id}/sync`, payload: {} });
  assert.equal(syncRes.statusCode, 200, syncRes.body);
  const syncBody = syncRes.json() as {
    synced: number;
    created: number;
    failed: unknown[];
    registry: { lastSyncStatus: string; templateCount: number; lastSyncedAt: string };
  };
  assert.equal(syncBody.synced, 1);
  assert.equal(syncBody.failed.length, 0);
  assert.equal(syncBody.registry.lastSyncStatus, 'ok');
  assert.equal(syncBody.registry.templateCount, 1);
  assert.ok(syncBody.registry.lastSyncedAt);

  const remoteList = (
    await app.inject({ method: 'GET', url: '/api/studio/templates?sourceType=registry_remote' })
  ).json() as { items: Array<{ id: string; name: string; version: string; sourceType: string; usageCount: number; tags: string[] }>; total: number };
  assert.equal(remoteList.total, 1);
  const remoteItem = remoteList.items[0];
  assert.ok(remoteItem, '应同步出远程模板');
  assert.equal(remoteItem.id, 'remote-demo');
  assert.equal(remoteItem.name, 'Remote Demo Template');
  assert.equal(remoteItem.version, '2.1.0');
  assert.equal(remoteItem.sourceType, 'registry_remote');
  assert.deepEqual(remoteItem.tags, ['remote', 'demo']);

  const remoteDetail = (
    await app.inject({ method: 'GET', url: `/api/studio/templates/${remoteItem.id}` })
  ).json() as {
    versions: Array<{ version: string; source: { sourceType: string; registryId: string; templateUrl?: string } }>;
    files: string[];
    declarations: { dependencies: Record<string, string> };
  };
  assert.equal(remoteDetail.versions.length, 1);
  assert.equal(remoteDetail.versions[0]?.version, '2.1.0');
  assert.equal(remoteDetail.versions[0]?.source.sourceType, 'registry_remote');
  assert.equal(remoteDetail.versions[0]?.source.registryId, registry.id);
  assert.ok(remoteDetail.versions[0]?.source.templateUrl?.endsWith('/files/remote-demo.zip'));
  assert.ok(remoteDetail.files.includes('src/main.ts'));
  assert.equal(remoteDetail.declarations.dependencies.react, '^19.0.0');

  // 二次同步应幂等（不新增版本、不重复创建模板）
  const syncAgain = await app.inject({ method: 'POST', url: `/api/studio/registries/${registry.id}/sync`, payload: {} });
  assert.equal(syncAgain.statusCode, 200, syncAgain.body);
  const againBody = syncAgain.json() as { synced: number; created: number; updated: number };
  assert.equal(againBody.synced, 1);
  assert.equal(againBody.created, 0);
  assert.equal(againBody.updated, 1);
  const detailAgain = (
    await app.inject({ method: 'GET', url: `/api/studio/templates/${remoteItem.id}` })
  ).json() as { versions: unknown[]; usageCount: number };
  assert.equal(detailAgain.versions.length, 1);
  assert.equal(detailAgain.usageCount, 0);

  // 远程模板一键建站
  const targetDir = join(root, 'remote-created');
  const scaffoldRes = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/from-template',
    payload: {
      projectName: 'Remote Created Site',
      targetDir,
      templateId: remoteItem.id,
      initGit: false,
      checkEnv: false,
      installDeps: false,
      writeProjectMemory: false,
    },
  });
  assert.equal(scaffoldRes.statusCode, 201, scaffoldRes.body);
  assert.ok(readFileSync(join(targetDir, 'src/main.ts'), 'utf8').includes('remote template'));
  assert.equal(existsSync(join(targetDir, '.env')), false);

  // shadcn-style items[] 索引兼容
  const shadcnCreate = await app.inject({
    method: 'POST',
    url: '/api/studio/registries',
    payload: { name: 'Shadcn Registry', url: `${baseUrl}/shadcn.json` },
  });
  assert.equal(shadcnCreate.statusCode, 201, shadcnCreate.body);
  const shadcnId = (shadcnCreate.json() as { id: string }).id;
  const shadcnSync = await app.inject({ method: 'POST', url: `/api/studio/registries/${shadcnId}/sync`, payload: {} });
  assert.equal(shadcnSync.statusCode, 200, shadcnSync.body);
  assert.equal((shadcnSync.json() as { synced: number }).synced, 1);
  const shadcnList = (
    await app.inject({ method: 'GET', url: '/api/studio/templates?sourceType=registry_remote&q=shadcn' })
  ).json() as { items: Array<{ id: string; name: string; files?: string[] }> };
  const shadcnItemTpl = shadcnList.items.find((item) => item.name === 'Shadcn Landing');
  assert.ok(shadcnItemTpl, '应同步 shadcn-style items[] 条目');
  const shadcnDetail = (
    await app.inject({ method: 'GET', url: `/api/studio/templates/${shadcnItemTpl.id}` })
  ).json() as { files: string[]; versions: unknown[] };
  assert.ok(shadcnDetail.files.includes('src/App.tsx'));
  assert.equal(shadcnDetail.versions.length, 1);

  // 删除市场源会连带清理其同步模板
  const deleteRegistry = await app.inject({ method: 'DELETE', url: `/api/studio/registries/${registry.id}` });
  assert.equal(deleteRegistry.statusCode, 200, deleteRegistry.body);
  assert.equal((deleteRegistry.json() as { deletedTemplates: number }).deletedTemplates, 1);
  const afterDelete = await app.inject({ method: 'GET', url: `/api/studio/templates/${remoteItem.id}` });
  assert.equal(afterDelete.statusCode, 404);
  assert.ok((hits['/registry.json'] ?? 0) >= 2, '同步应实际读取本地 mock registry.json');

  // 无效 registry.json 同步失败应可读且记录 lastSyncStatus=error
  const badRegistry = await app.inject({
    method: 'POST',
    url: '/api/studio/registries',
    payload: { name: 'Broken Registry', url: `${baseUrl}/missing.json` },
  });
  assert.equal(badRegistry.statusCode, 201);
  const badSync = await app.inject({
    method: 'POST',
    url: `/api/studio/registries/${(badRegistry.json() as { id: string }).id}/sync`,
    payload: {},
  });
  assert.equal(badSync.statusCode, 502);
  const registriesList = (await app.inject({ method: 'GET', url: '/api/studio/registries' })).json() as {
    items: Array<{ name: string; lastSyncStatus: string | null; lastSyncError: string | null }>;
  };
  const broken = registriesList.items.find((item) => item.name === 'Broken Registry');
  assert.equal(broken?.lastSyncStatus, 'error');
  assert.ok(broken?.lastSyncError);
});

test('权限：跨团队/非所有者修改删除越权拦截；官方内置仅管理员可禁用；自定义 DESIGN.md 团队共享与权限', async (t) => {
  const root = makeTempDir(t);
  const actors: Record<string, { actorId: string; teamId: string | null; teamIds: string[]; admin: boolean }> = {
    alice: { actorId: 'alice', teamId: 'team-a', teamIds: ['team-a'], admin: false },
    carol: { actorId: 'carol', teamId: 'team-a', teamIds: ['team-a'], admin: false },
    bob: { actorId: 'bob', teamId: 'team-b', teamIds: ['team-b'], admin: false },
    admin: { actorId: 'admin', teamId: null, teamIds: [], admin: true },
  };
  const app = buildApp({
    env: { ...NO_AUTH_ENV, LOG_LEVEL: 'silent', DAEX_DB_PATH: join(root, 'perm.db') },
    projects: {
      authorize: (request) => {
        const key = request.headers['x-test-actor'];
        return (typeof key === 'string' ? actors[key] : undefined) ?? null;
      },
    },
    studioScaffolder: { allowedRoots: [root] },
    studioTemplates: { storageDir: join(root, 'perm-store') },
  });
  t.after(async () => {
    await app.close();
  });
  const headers = (actor: string) => ({ 'x-test-actor': actor });
  const zip = await makeZip(webEntries());
  const baseBody = {
    fileName: 'team-shared.zip',
    contentBase64: zip.toString('base64'),
    name: 'Team Shared Template',
    visibility: 'team',
  };

  // alice 上传为 team-a 可见
  const uploadRes = await app.inject({
    method: 'POST',
    url: '/api/studio/templates/upload',
    headers: headers('alice'),
    payload: baseBody,
  });
  assert.equal(uploadRes.statusCode, 201, uploadRes.body);
  const tpl = uploadRes.json() as { template: { id: string; ownerId: string; teamId: string; visibility: string } };
  const tplId = tpl.template.id;
  assert.equal(tpl.template.ownerId, 'alice');
  assert.equal(tpl.template.teamId, 'team-a');
  assert.equal(tpl.template.visibility, 'team');

  // 同团队 carol 可读不可管理；跨团队 bob 完全不可见/不可读
  assert.equal((await app.inject({ method: 'GET', url: `/api/studio/templates/${tplId}`, headers: headers('carol') })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: `/api/studio/templates/${tplId}`, headers: headers('bob') })).statusCode, 404);
  const carolList = (await app.inject({ method: 'GET', url: '/api/studio/templates?mine=1', headers: headers('carol') })).json() as { items: Array<{ id: string }> };
  assert.ok(!carolList.items.some((item) => item.id === tplId));
  const bobList = (await app.inject({ method: 'GET', url: '/api/studio/templates?q=Team%20Shared', headers: headers('bob') })).json() as { items: Array<{ id: string }> };
  assert.ok(!bobList.items.some((item) => item.id === tplId));

  for (const actor of ['carol', 'bob']) {
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/studio/templates/${tplId}`,
      headers: headers(actor),
      payload: { name: 'Hacked Name' },
    });
    assert.equal(patchRes.statusCode, 403, `${actor} 修改应被 403 拦截`);
    const deleteRes = await app.inject({ method: 'DELETE', url: `/api/studio/templates/${tplId}`, headers: headers(actor) });
    assert.equal(deleteRes.statusCode, 403, `${actor} 删除应被 403 拦截`);
    const versionRes = await app.inject({
      method: 'POST',
      url: `/api/studio/templates/${tplId}/versions`,
      headers: headers(actor),
      payload: { contentBase64: zip.toString('base64'), fileName: 'v2.zip' },
    });
    assert.equal(versionRes.statusCode, 403, `${actor} 新增版本应被 403 拦截`);
  }

  // 所有者 alice 可以改 visibility=public、加版本
  const patchRes = await app.inject({
    method: 'PATCH',
    url: `/api/studio/templates/${tplId}`,
    headers: headers('alice'),
    payload: { visibility: 'public', description: '公开给所有人' },
  });
  assert.equal(patchRes.statusCode, 200, patchRes.body);
  assert.equal((patchRes.json() as { visibility: string }).visibility, 'public');
  assert.equal((await app.inject({ method: 'GET', url: `/api/studio/templates/${tplId}`, headers: headers('bob') })).statusCode, 200);
  const bobPatch = await app.inject({
    method: 'PATCH',
    url: `/api/studio/templates/${tplId}`,
    headers: headers('bob'),
    payload: { visibility: 'private' },
  });
  assert.equal(bobPatch.statusCode, 403, '公开后普通用户仍不可修改他人模板');

  const v2Zip = await makeZip(webEntries({ 'index.html': '<!doctype html><html><body>v2</body></html>' }));
  const versionRes = await app.inject({
    method: 'POST',
    url: `/api/studio/templates/${tplId}/versions`,
    headers: headers('alice'),
    payload: { contentBase64: v2Zip.toString('base64'), fileName: 'team-shared-v2.zip', changelog: '更新首页' },
  });
  assert.equal(versionRes.statusCode, 201, versionRes.body);
  const versionBody = versionRes.json() as { version: string; template: { versions: Array<{ version: string; changelog?: string }>; version: string } };
  assert.equal(versionBody.version, '1.0.1');
  assert.equal(versionBody.template.versions.length, 2);
  assert.equal(versionBody.template.version, '1.0.1');
  const conflictVersion = await app.inject({
    method: 'POST',
    url: `/api/studio/templates/${tplId}/versions`,
    headers: headers('alice'),
    payload: { version: '1.0.1', contentBase64: v2Zip.toString('base64') },
  });
  assert.equal(conflictVersion.statusCode, 409);

  // 用版本 1.0.0 建站（指定旧版本）与默认最新版本
  const oldDir = join(root, 'old-version-site');
  const oldScaffold = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/from-template',
    headers: headers('bob'),
    payload: {
      projectName: 'Old Version Site',
      targetDir: oldDir,
      templateId: tplId,
      version: '1.0.0',
      initGit: false,
      checkEnv: false,
      installDeps: false,
      writeProjectMemory: false,
    },
  });
  assert.equal(oldScaffold.statusCode, 201, oldScaffold.body);
  assert.ok(readFileSync(join(oldDir, 'index.html'), 'utf8').includes('id="app"'));
  const newDir = join(root, 'new-version-site');
  const newScaffold = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/from-template',
    headers: headers('bob'),
    payload: {
      projectName: 'New Version Site',
      targetDir: newDir,
      templateId: tplId,
      initGit: false,
      checkEnv: false,
      installDeps: false,
      writeProjectMemory: false,
    },
  });
  assert.equal(newScaffold.statusCode, 201, newScaffold.body);
  assert.ok(readFileSync(join(newDir, 'index.html'), 'utf8').includes('v2'));

  // 所有者删除
  const ownerDelete = await app.inject({ method: 'DELETE', url: `/api/studio/templates/${tplId}`, headers: headers('alice') });
  assert.equal(ownerDelete.statusCode, 200, ownerDelete.body);
  assert.equal((await app.inject({ method: 'GET', url: `/api/studio/templates/${tplId}`, headers: headers('alice') })).statusCode, 404);

  // 官方内置：普通用户仅可读，禁用/启用需管理员
  const aliceDisable = await app.inject({
    method: 'PATCH',
    url: '/api/studio/templates/web-react-vite',
    headers: headers('alice'),
    payload: { status: 'disabled' },
  });
  assert.equal(aliceDisable.statusCode, 403);
  const adminDisable = await app.inject({
    method: 'PATCH',
    url: '/api/studio/templates/web-react-vite',
    headers: headers('admin'),
    payload: { status: 'disabled' },
  });
  assert.equal(adminDisable.statusCode, 200, adminDisable.body);
  assert.equal((adminDisable.json() as { status: string }).status, 'disabled');
  const aliceListAfterDisable = (await app.inject({ method: 'GET', url: '/api/studio/templates', headers: headers('alice') })).json() as { items: Array<{ id: string }> };
  assert.ok(!aliceListAfterDisable.items.some((item) => item.id === 'web-react-vite'));
  const adminEnable = await app.inject({
    method: 'PATCH',
    url: '/api/studio/templates/web-react-vite',
    headers: headers('admin'),
    payload: { status: 'published' },
  });
  assert.equal(adminEnable.statusCode, 200, adminEnable.body);
  const aliceListAfterEnable = (await app.inject({ method: 'GET', url: '/api/studio/templates', headers: headers('alice') })).json() as { items: Array<{ id: string }> };
  assert.ok(aliceListAfterEnable.items.some((item) => item.id === 'web-react-vite'));
  const aliceBuiltinEdit = await app.inject({
    method: 'PATCH',
    url: '/api/studio/templates/web-react-vite',
    headers: headers('alice'),
    payload: { name: 'Renamed' },
  });
  assert.equal(aliceBuiltinEdit.statusCode, 403);
  const adminDisableByDelete = await app.inject({
    method: 'DELETE',
    url: '/api/studio/templates/web-admin-vite',
    headers: headers('admin'),
  });
  assert.equal(adminDisableByDelete.statusCode, 200, adminDisableByDelete.body);
  assert.equal((adminDisableByDelete.json() as { disabled?: boolean }).disabled, true);
  await app.inject({ method: 'PATCH', url: '/api/studio/templates/web-admin-vite', headers: headers('admin'), payload: { status: 'published' } });

  // 自定义 DESIGN.md：上传 → 团队可见 → 用于建站 → 跨团队不可见/不可删
  const presetCreate = await app.inject({
    method: 'POST',
    url: '/api/studio/design-presets',
    headers: headers('alice'),
    payload: {
      name: 'Team Aurora',
      description: '团队极光风格',
      visibility: 'team',
      tags: ['aurora', 'team'],
      themeMode: 'dark',
      palette: { background: '#0b1020', foreground: '#e2e8f0', primary: '#38bdf8' },
      designMarkdown: '# Team Aurora\n\n- 深空背景\n- 极光蓝主色\n- 大圆角卡片',
      tailwindThemeCss: '@theme { --color-primary: #38bdf8; }',
    },
  });
  assert.equal(presetCreate.statusCode, 201, presetCreate.body);
  const preset = presetCreate.json() as { id: string; sourceType: string; visibility: string; designMarkdown: string; palette: { background: string } };
  assert.equal(preset.sourceType, 'custom');
  assert.equal(preset.visibility, 'team');
  assert.equal(preset.palette.background, '#0b1020');

  const carolPresets = (await app.inject({ method: 'GET', url: '/api/studio/design-presets', headers: headers('carol') })).json() as { items: Array<{ id: string }>; total: number };
  assert.ok(carolPresets.items.some((item) => item.id === preset.id));
  assert.ok(carolPresets.total >= 7, '应返回内置预设 + 自定义预设');
  const bobPresets = (await app.inject({ method: 'GET', url: '/api/studio/design-presets', headers: headers('bob') })).json() as { items: Array<{ id: string }> };
  assert.ok(!bobPresets.items.some((item) => item.id === preset.id));
  for (const actor of ['bob', 'carol']) {
    const del = await app.inject({
      method: 'DELETE',
      url: `/api/studio/design-presets/${preset.id}`,
      headers: headers(actor),
    });
    assert.equal(del.statusCode, 403, `${actor} 删除自定义预设应被拦截`);
  }
  const builtinPresetDelete = await app.inject({
    method: 'DELETE',
    url: '/api/studio/design-presets/dark-tech',
    headers: headers('admin'),
  });
  assert.equal(builtinPresetDelete.statusCode, 403);

  // 同团队 carol 使用自定义 DESIGN.md 预设建站
  const presetSiteDir = join(root, 'preset-site');
  const presetScaffold = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/from-template',
    headers: headers('carol'),
    payload: {
      projectName: 'Aurora Site',
      targetDir: presetSiteDir,
      templateId: 'web-static-vite',
      designPresetId: preset.id,
      variables: { projectTitle: 'Aurora' },
      initGit: false,
      checkEnv: false,
      installDeps: false,
      writeProjectMemory: false,
    },
  });
  assert.equal(presetScaffold.statusCode, 201, presetScaffold.body);
  const designFile = readFileSync(join(presetSiteDir, '.daxe/DESIGN.md'), 'utf8');
  assert.ok(designFile.includes('Team Aurora'), '自定义 DESIGN.md 内容应写入 .daxe/DESIGN.md');
  // 跨团队 bob 不能使用该团队预设
  const bobPresetSite = join(root, 'bob-preset-site');
  const bobPresetScaffold = await app.inject({
    method: 'POST',
    url: '/api/studio/projects/from-template',
    headers: headers('bob'),
    payload: {
      projectName: 'Bob Site',
      targetDir: bobPresetSite,
      templateId: 'web-static-vite',
      designPresetId: preset.id,
      initGit: false,
      checkEnv: false,
      installDeps: false,
      writeProjectMemory: false,
    },
  });
  assert.equal(bobPresetScaffold.statusCode, 404, '跨团队不可使用对方团队的私有/团队视觉风格');

  const ownerPresetDelete = await app.inject({
    method: 'DELETE',
    url: `/api/studio/design-presets/${preset.id}`,
    headers: headers('alice'),
  });
  assert.equal(ownerPresetDelete.statusCode, 200, ownerPresetDelete.body);
});
