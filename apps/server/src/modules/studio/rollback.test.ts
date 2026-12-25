import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createUnifiedDiff, StudioRollbackService } from './rollback.ts';

function tempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    } catch {
      /* Windows 句柄延迟 */
    }
  });
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    encoding: 'utf8',
  });
}

function initGitProject(t: TestContext): string {
  const dir = tempDir(t, 'daxe-studio-rollback-git-');
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  writeFileSync(join(dir, 'a.txt'), 'A: original user baseline\n');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'b.ts'), 'export const b = 1;\n');
  writeFileSync(join(dir, '.gitignore'), 'node_modules\ndist\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'initial']);
  return dir;
}

function read(path: string): string {
  return readFileSync(path, 'utf8');
}

test('Git 快照与回滚：AI 修改 B + 新增 C 全部撤销，用户未提交的 A 手工改动 100% 保留', async (t) => {
  const workspace = initGitProject(t);
  const stateDir = tempDir(t, 'daxe-studio-rollback-state-');
  const service = new StudioRollbackService({ stateDir });

  // 用户本轮开始前手工修改 A（未提交，且已被用户暂存）；AI 修改 B 并新增 C。
  writeFileSync(join(workspace, 'a.txt'), 'A: USER HAND EDIT — must survive rollback\n');
  git(workspace, ['add', 'a.txt']);
  const headBefore = git(workspace, ['rev-parse', 'HEAD']).trim();
  const stagedBefore = git(workspace, ['diff', '--cached', '--name-only']).trim();

  const turn = await service.beginTurn({
    studioProjectId: 'proj-1',
    workspacePath: workspace,
    sessionId: 'sess-1',
    prompt: '调整首页布局',
  });
  assert.equal(turn.status, 'open');
  assert.equal(turn.snapshotKind, 'git');
  assert.deepEqual(turn.userDirtyFiles, ['a.txt'], '必须记录本轮开始前用户已有的未提交改动');
  assert.ok(turn.snapshot?.gitBaselineTree, '必须写入 Git tree 基线');
  assert.ok(turn.snapshot?.gitRef, '基线快照应锚定到私有 ref 以防 GC');
  // 快照过程绝不能修改用户暂存区 / HEAD
  assert.equal(git(workspace, ['rev-parse', 'HEAD']).trim(), headBefore);
  assert.equal(git(workspace, ['diff', '--cached', '--name-only']).trim(), stagedBefore);

  writeFileSync(join(workspace, 'src', 'b.ts'), 'export const b = 2;\n// AI changed layout\n');
  writeFileSync(join(workspace, 'src', 'c.ts'), 'export const c = "new by AI";\n');

  const finished = await service.finishTurn('proj-1', turn.id);
  assert.equal(finished.status, 'completed');
  assert.deepEqual(
    finished.changes.map((item) => `${item.kind}:${item.path}`),
    ['modify:src/b.ts', 'create:src/c.ts'],
    'AI 改动文件集必须只包含 B 与 C，不能混入用户原有的 A',
  );
  assert.deepEqual(finished.userDirtyFiles, ['a.txt']);

  const diff = await service.getDiff('proj-1', 'src/b.ts', turn.id);
  assert.match(diff.diff, /^diff --git a\/src\/b\.ts b\/src\/b\.ts/m);
  assert.match(diff.diff, /-export const b = 1;/);
  assert.match(diff.diff, /\+export const b = 2;/);
  assert.match(diff.diff, /@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/);
  const newDiff = await service.getDiff('proj-1', 'src/c.ts', turn.id);
  assert.match(newDiff.diff, /new file mode 100644/);
  assert.match(newDiff.diff, /\+export const c = "new by AI";/);

  const rollback = await service.rollbackTurn('proj-1', { turnId: turn.id });
  assert.equal(rollback.ok, true);
  assert.deepEqual(rollback.restored, ['src/b.ts']);
  assert.deepEqual(rollback.deleted, ['src/c.ts']);
  assert.deepEqual(rollback.conflicts, []);
  assert.equal(rollback.turn.status, 'rolled-back');

  assert.equal(read(join(workspace, 'src', 'b.ts')), 'export const b = 1;\n');
  assert.equal(existsSync(join(workspace, 'src', 'c.ts')), false, 'AI 新增文件 C 必须被删除');
  assert.equal(
    read(join(workspace, 'a.txt')),
    'A: USER HAND EDIT — must survive rollback\n',
    '用户原有未提交改动必须 100% 保留',
  );
  assert.equal(git(workspace, ['rev-parse', 'HEAD']).trim(), headBefore, '回滚不应改动 HEAD');
  assert.equal(git(workspace, ['diff', '--cached', '--name-only']).trim(), 'a.txt', '用户暂存区保持原样');
  assert.match(git(workspace, ['status', '--porcelain']), /^M {2}a\.txt/m);

  // 幂等：再次撤销不会报错或重复改动
  const again = await service.rollbackTurn('proj-1', { turnId: turn.id });
  assert.equal(again.ok, true);
  assert.equal(again.alreadyRolledBack, true);
  assert.equal(read(join(workspace, 'a.txt')), 'A: USER HAND EDIT — must survive rollback\n');
});

test('安全冲突：本轮结束后用户又改了 AI 改过的文件 → 明确报冲突并跳过，绝不覆盖', async (t) => {
  const workspace = initGitProject(t);
  const stateDir = tempDir(t, 'daxe-studio-rollback-state-');
  const service = new StudioRollbackService({ stateDir });

  const turn = await service.beginTurn({ studioProjectId: 'proj-2', workspacePath: workspace });
  writeFileSync(join(workspace, 'src', 'b.ts'), 'export const b = 2; // AI\n');
  writeFileSync(join(workspace, 'src', 'c.ts'), 'export const c = 1;\n');
  await service.finishTurn('proj-2', turn.id);

  // 用户在 AI 结束后又手工编辑了 B
  writeFileSync(join(workspace, 'src', 'b.ts'), 'export const b = 2; // AI + USER\n');

  // finish 必须幂等：重复 finish 不能再把用户的手工编辑并入「AI 改动集」
  const refinished = await service.finishTurn('proj-2', turn.id);
  assert.equal(refinished.status, 'completed');
  assert.deepEqual(refinished.changes.map((item) => item.path), ['src/b.ts', 'src/c.ts']);
  assert.match(
    readFileSync(join(workspace, 'src', 'b.ts'), 'utf8'),
    /AI \+ USER/,
    '重复 finish 不得改动工作区',
  );

  const result = await service.rollbackTurn('proj-2', { turnId: turn.id });
  assert.equal(result.ok, false);
  assert.deepEqual(result.restored, []);
  assert.deepEqual(result.deleted, ['src/c.ts']);
  assert.deepEqual(
    result.conflicts.map((item) => `${item.path}:${item.reason}`),
    ['src/b.ts:modified-after-turn'],
  );
  assert.equal(read(join(workspace, 'src', 'b.ts')), 'export const b = 2; // AI + USER\n');
  assert.equal(existsSync(join(workspace, 'src', 'c.ts')), false);
  assert.equal(result.turn.status, 'rolled-back-partial');
  assert.match(result.conflicts[0]!.message, /跳过|未覆盖/);
});

test('用户在本轮前改过 A 且 AI 也改了 A：回滚恢复到用户 AI 前的版本，而非 HEAD 版本', async (t) => {
  const workspace = initGitProject(t);
  const stateDir = tempDir(t, 'daxe-studio-rollback-state-');
  const service = new StudioRollbackService({ stateDir });

  writeFileSync(join(workspace, 'a.txt'), 'A: user pre-edit\n');
  const turn = await service.beginTurn({ studioProjectId: 'proj-3', workspacePath: workspace });
  writeFileSync(join(workspace, 'a.txt'), 'A: user pre-edit + ai edit\n');
  await service.finishTurn('proj-3', turn.id);

  const finished = service.getTurn('proj-3', turn.id)!;
  assert.deepEqual(finished.changes.map((item) => item.path), ['a.txt']);
  assert.equal(finished.changes[0]?.userDirty, true, '应标注该文件含用户修改前未提交改动');

  const result = await service.rollbackTurn('proj-3', { turnId: turn.id });
  assert.equal(result.ok, true);
  assert.equal(read(join(workspace, 'a.txt')), 'A: user pre-edit\n', '保留用户本轮前的改动，只撤销 AI 增量');
});

test('非 Git 工作区回退到内容寻址文件快照：diff、回滚、删除新增文件、保留用户改动', async (t) => {
  const workspace = tempDir(t, 'daxe-studio-rollback-files-');
  const stateDir = tempDir(t, 'daxe-studio-rollback-state-');
  const service = new StudioRollbackService({ stateDir });
  mkdirSync(join(workspace, 'src'), { recursive: true });
  writeFileSync(join(workspace, 'a.txt'), 'A original\n');
  writeFileSync(join(workspace, 'src', 'b.ts'), 'line1\nline2\n');
  // 用户手工修改 A（无 Git，尚未提交概念），AI 改 B、新增 C
  writeFileSync(join(workspace, 'a.txt'), 'A user edit\n');

  const turn = await service.beginTurn({ studioProjectId: 'proj-files', workspacePath: workspace });
  assert.equal(turn.snapshotKind, 'files');
  writeFileSync(join(workspace, 'src', 'b.ts'), 'line1\nline2-ai\n');
  writeFileSync(join(workspace, 'src', 'c.ts'), 'new c\n');
  const finished = await service.finishTurn('proj-files', turn.id);
  assert.deepEqual(
    finished.changes.map((item) => `${item.kind}:${item.path}`),
    ['modify:src/b.ts', 'create:src/c.ts'],
  );
  const diff = await service.getDiff('proj-files', 'src/b.ts', turn.id);
  assert.match(diff.diff, /-line2\n\+line2-ai/);
  const newDiff = await service.getDiff('proj-files', 'src/c.ts', turn.id);
  assert.match(newDiff.diff, /new file mode/);

  const result = await service.rollbackTurn('proj-files', { turnId: turn.id });
  assert.equal(result.ok, true);
  assert.equal(read(join(workspace, 'src', 'b.ts')), 'line1\nline2\n');
  assert.equal(existsSync(join(workspace, 'src', 'c.ts')), false);
  assert.equal(read(join(workspace, 'a.txt')), 'A user edit\n');
});

test('Unified Diff 工具：新增 / 删除 / 修改与二进制', () => {
  const added = createUnifiedDiff('src/new.ts', null, 'a\nb\n');
  assert.match(added.diff, /^--- \/dev\/null/m);
  assert.match(added.diff, /@@ -0,0 \+1,2 @@/);
  assert.equal(added.additions, 2);

  const deleted = createUnifiedDiff('old.txt', 'x\ny\n', null);
  assert.match(deleted.diff, /^\+\+\+ \/dev\/null/m);
  assert.equal(deleted.deletions, 2);

  const modified = createUnifiedDiff('f.txt', 'a\nb\nc\n', 'a\nB\nc\n');
  assert.match(modified.diff, /-b\n\+B/);
  assert.equal(modified.additions, 1);
  assert.equal(modified.deletions, 1);

  const binary = createUnifiedDiff('img.bin', 'a', 'a\0b');
  assert.equal(binary.binary, true);
  assert.match(binary.diff, /Binary files/);
});

test('Git 快照回归：缺少 .gitignore 且包含 node_modules 时自动排除依赖目录，不阻塞、不误入变更集', async (t) => {
  const workspace = tempDir(t, 'daxe-studio-rollback-no-gitignore-');
  const stateDir = tempDir(t, 'daxe-studio-rollback-state-nogi-');
  git(workspace, ['init', '-q', '-b', 'main']);
  git(workspace, ['config', 'user.name', 'Test User']);
  git(workspace, ['config', 'user.email', 'test@example.com']);
  mkdirSync(join(workspace, 'src'), { recursive: true });
  writeFileSync(join(workspace, 'src', 'App.tsx'), 'export const app = 1;\n');
  git(workspace, ['add', '-A']);
  git(workspace, ['commit', '-q', '-m', 'initial without gitignore']);

  // 模拟 pnpm install 后产生大量未忽略的 node_modules 文件（无 .gitignore）
  mkdirSync(join(workspace, 'node_modules', 'demo-pkg'), { recursive: true });
  writeFileSync(join(workspace, 'node_modules', 'demo-pkg', 'index.js'), 'module.exports = 42;\n');

  const service = new StudioRollbackService({ stateDir });
  const turn = await service.beginTurn({
    studioProjectId: 'proj-nogi',
    workspacePath: workspace,
    sessionId: 'sess-nogi',
    prompt: '修改首页按钮',
  });
  assert.equal(turn.snapshotKind, 'git');
  assert.equal(
    turn.userDirtyFiles.some((p) => p.startsWith('node_modules/')),
    false,
    'node_modules 不得计入用户未提交文件列表',
  );

  writeFileSync(join(workspace, 'src', 'App.tsx'), 'export const app = 2;\n');
  writeFileSync(join(workspace, 'node_modules', 'demo-pkg', 'extra.js'), 'module.exports = 99;\n');

  const finished = await service.finishTurn('proj-nogi', turn.id);
  assert.deepEqual(
    finished.changes.map((c) => `${c.kind}:${c.path}`),
    ['modify:src/App.tsx'],
    'node_modules 内的文件变动不得混入 AI 改动集',
  );
});

test('Git 快照回归：存在 .gitignore 忽略 node_modules 时快照与回滚均正常（不报 ignored by .gitignore）', async (t) => {
  const workspace = tempDir(t, 'daxe-studio-rollback-with-gitignore-');
  const stateDir = tempDir(t, 'daxe-studio-rollback-state-withgi-');
  git(workspace, ['init', '-q', '-b', 'main']);
  git(workspace, ['config', 'user.name', 'Test User']);
  git(workspace, ['config', 'user.email', 'test@example.com']);
  mkdirSync(join(workspace, 'src'), { recursive: true });
  writeFileSync(join(workspace, '.gitignore'), 'node_modules\ndist\n.vite\n');
  writeFileSync(join(workspace, 'src', 'App.tsx'), 'export const title = "before";\n');
  git(workspace, ['add', '-A']);
  git(workspace, ['commit', '-q', '-m', 'initial with gitignore']);

  // 已安装依赖，且工作区还有未跟踪的 lockfile
  mkdirSync(join(workspace, 'node_modules', 'demo-pkg'), { recursive: true });
  writeFileSync(join(workspace, 'node_modules', 'demo-pkg', 'index.js'), 'module.exports = 1;\n');
  writeFileSync(join(workspace, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');

  const service = new StudioRollbackService({ stateDir });
  const turn = await service.beginTurn({
    studioProjectId: 'proj-withgi',
    workspacePath: workspace,
    sessionId: 'sess-withgi',
    prompt: '在页面中新建一个对话框',
  });
  assert.equal(turn.snapshotKind, 'git');
  assert.deepEqual(turn.userDirtyFiles, ['pnpm-lock.yaml']);

  writeFileSync(join(workspace, 'src', 'App.tsx'), 'export const title = "after";\n');
  const finished = await service.finishTurn('proj-withgi', turn.id);
  assert.deepEqual(
    finished.changes.map((c) => `${c.kind}:${c.path}`),
    ['modify:src/App.tsx'],
  );

  const rolled = await service.rollbackTurn('proj-withgi', { turnId: turn.id });
  assert.equal(rolled.ok, true);
  assert.equal(readFileSync(join(workspace, 'src', 'App.tsx'), 'utf8'), 'export const title = "before";\n');
});

test('非 Git 快照回归：排除 .daxe/backups、本地数据库/凭据、.gitignore 与超大单文件，避免 96MB 阻断', async (t) => {
  const workspace = tempDir(t, 'daxe-studio-rollback-exclude-big-');
  const stateDir = tempDir(t, 'daxe-studio-rollback-state-big-');
  mkdirSync(join(workspace, '.daxe', 'backups'), { recursive: true });
  mkdirSync(join(workspace, 'src'), { recursive: true });
  mkdirSync(join(workspace, 'logs'), { recursive: true });
  mkdirSync(join(workspace, 'assets'), { recursive: true });

  writeFileSync(join(workspace, '.gitignore'), 'logs/*.log\n');
  writeFileSync(join(workspace, 'src', 'app.ts'), 'export const v = 1;\n');
  // 1.2MB 模拟数据库备份（超过本测试 1MB 的 maxFallbackBytes 上限）
  writeFileSync(join(workspace, '.daxe', 'backups', 'prod.db'), Buffer.alloc(1200 * 1024, 1));
  writeFileSync(join(workspace, '.daxe', 'studio-database.local.json'), '{"secret":"no-snapshot"}\n');
  writeFileSync(join(workspace, '.daxe', 'studio-test.db'), 'sqlite-dummy');
  writeFileSync(join(workspace, 'logs', 'debug.log'), 'noisy log line\n');
  // 超过 maxFallbackSingleFileBytes (16KB) 的二进制资源文件
  writeFileSync(join(workspace, 'assets', 'big.bin'), Buffer.alloc(32 * 1024, 2));

  const service = new StudioRollbackService({
    stateDir,
    maxFallbackBytes: 1024 * 1024,
    maxFallbackSingleFileBytes: 16 * 1024,
  });
  const turn = await service.beginTurn({ studioProjectId: 'proj-big', workspacePath: workspace });
  assert.equal(turn.snapshotKind, 'files');
  const baseKeys = Object.keys(turn.snapshot?.baselineFiles ?? {});
  assert.deepEqual(baseKeys.sort(), ['.gitignore', 'src/app.ts']);

  writeFileSync(join(workspace, 'src', 'app.ts'), 'export const v = 2;\n');
  writeFileSync(join(workspace, '.daxe', 'backups', 'prod2.db'), Buffer.alloc(1024, 3));
  writeFileSync(join(workspace, 'logs', 'debug.log'), 'updated log\n');
  const finished = await service.finishTurn('proj-big', turn.id);
  assert.deepEqual(
    finished.changes.map((c) => `${c.kind}:${c.path}`),
    ['modify:src/app.ts'],
  );

  const rolled = await service.rollbackTurn('proj-big', { turnId: turn.id });
  assert.equal(rolled.ok, true);
  assert.equal(read(join(workspace, 'src', 'app.ts')), 'export const v = 1;\n');
});

test('Git 快照回归：陈旧的 .studio-snapshot-ignore 自动刷新并排除 .daxe/backups 与本地凭据文件', async (t) => {
  const workspace = tempDir(t, 'daxe-studio-rollback-stale-ignore-');
  const stateDir = tempDir(t, 'daxe-studio-rollback-state-stale-');
  git(workspace, ['init', '-q', '-b', 'main']);
  git(workspace, ['config', 'user.name', 'Test User']);
  git(workspace, ['config', 'user.email', 'test@example.com']);
  mkdirSync(join(workspace, 'src'), { recursive: true });
  writeFileSync(join(workspace, 'src', 'index.ts'), 'export const a = 1;\n');
  git(workspace, ['add', '-A']);
  git(workspace, ['commit', '-q', '-m', 'init']);

  // 预先写入旧版忽略文件（不含 .daxe/backups/ 和 .daxe/*.local.json）
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, '.studio-snapshot-ignore'), 'node_modules/\n', 'utf8');

  mkdirSync(join(workspace, '.daxe', 'backups'), { recursive: true });
  writeFileSync(join(workspace, '.daxe', 'backups', 'prod.db'), 'big-backup');
  writeFileSync(join(workspace, '.daxe', 'studio-database.local.json'), '{"pass":"secret"}');

  const service = new StudioRollbackService({ stateDir });
  const turn = await service.beginTurn({ studioProjectId: 'proj-stale', workspacePath: workspace });
  assert.equal(turn.snapshotKind, 'git');
  assert.deepEqual(turn.userDirtyFiles, []);

  writeFileSync(join(workspace, 'src', 'index.ts'), 'export const a = 2;\n');
  const finished = await service.finishTurn('proj-stale', turn.id);
  assert.deepEqual(
    finished.changes.map((c) => `${c.kind}:${c.path}`),
    ['modify:src/index.ts'],
  );
  const refreshedIgnore = readFileSync(join(stateDir, '.studio-snapshot-ignore'), 'utf8');
  assert.match(refreshedIgnore, /\.daxe\/backups\//);
  assert.match(refreshedIgnore, /\.daxe\/\*\.local\.json/);
});
