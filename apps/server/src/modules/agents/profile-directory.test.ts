import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AccountRelayError } from './account-relay-errors.ts';
import {
  canonicalPathKey,
  initProfileDirectory,
  inspectProfileDirectory,
  pathsOverlap,
  resolveProfileDirectory,
  syncSessionDirectory,
} from './profile-directory.ts';

function tempRoot(t: TestContext): { base: string; root: string } {
  const base = mkdtempSync(join(tmpdir(), 'daex-account-dir-'));
  const root = join(base, 'profiles');
  mkdirSync(root, { recursive: true });
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return { base, root };
}

function dirLink(target: string, linkPath: string): void {
  symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

function expectCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof AccountRelayError, `应抛 AccountRelayError，实际：${String(error)}`);
    assert.equal(error.code, code);
    return true;
  });
}

test('TAN-11213 路径边界：root 内合法，root 外 / .. / 控制字符 / 文件冲突全部拦截', (t) => {
  const { base, root } = tempRoot(t);
  const resolved = resolveProfileDirectory(root, 'codex/primary');
  assert.equal(resolved, resolveProfileDirectory(root, join(root, 'codex', 'primary')));
  assert.equal(canonicalPathKey(resolved), canonicalPathKey(join(root, 'codex', 'primary')));

  expectCode(() => resolveProfileDirectory(root, '../escape'), 'PATH_ESCAPE');
  expectCode(() => resolveProfileDirectory(root, 'codex/../../escape'), 'PATH_ESCAPE');
  expectCode(() => resolveProfileDirectory(root, join(base, 'outside')), 'PATH_ESCAPE');
  expectCode(() => resolveProfileDirectory(root, '.'), 'INVALID_PATH');
  expectCode(() => resolveProfileDirectory(root, ''), 'INVALID_PATH');
  expectCode(() => resolveProfileDirectory(root, 'codex/bad\u0000name'), 'INVALID_PATH');
  expectCode(() => resolveProfileDirectory(root, 'file:///tmp/escape'), 'INVALID_PATH');

  writeFileSync(join(root, 'plain-file'), 'x');
  expectCode(() => resolveProfileDirectory(root, 'plain-file'), 'PATH_CONFLICT');
  expectCode(() => resolveProfileDirectory(root, 'plain-file/nested'), 'PATH_CONFLICT');

  const inspectedBefore = inspectProfileDirectory(root, 'codex/not-created-yet');
  assert.equal(inspectedBefore.ok, true);
  assert.equal(inspectedBefore.exists, false);
  assert.equal(inspectedBefore.isDirectory, false);
  assert.equal(inspectProfileDirectory(root, '../escape').ok, false);
  assert.equal(inspectProfileDirectory(root, '../escape').code, 'PATH_ESCAPE');
});

test('TAN-11213 路径边界：软链 / Junction 逃逸即使目标不存在也被 realpath 拦截', (t) => {
  if (!['win32', 'linux', 'darwin'].includes(process.platform)) return;
  const { base, root } = tempRoot(t);
  const outside = join(base, 'outside');
  mkdirSync(outside, { recursive: true });
  const linked = join(root, 'linked');
  dirLink(outside, linked);

  expectCode(() => resolveProfileDirectory(root, 'linked'), 'PATH_ESCAPE');
  expectCode(() => resolveProfileDirectory(root, 'linked/not-yet-created'), 'PATH_ESCAPE');
  assert.equal(inspectProfileDirectory(root, 'linked/not-yet-created').ok, false);
  // 只有 root 内的合法路径仍可用。
  assert.equal(inspectProfileDirectory(root, 'codex/inside').ok, true);
});

test('TAN-11213 目录重叠判定按路径段比较（/a/b 与 /a/bc 不误判）', () => {
  assert.equal(pathsOverlap(join('a', 'b'), join('a', 'b')), true);
  assert.equal(pathsOverlap(join('a', 'b'), join('a', 'b', 'c')), true);
  assert.equal(pathsOverlap(join('a', 'b', 'c'), join('a', 'b')), true);
  assert.equal(pathsOverlap(join('a', 'b'), join('a', 'bc')), false);
});

test('TAN-11213 Codex 独立 CODEX_HOME：幂等初始化、sessions 独立目录、auth.json 字节不变', (t) => {
  const { root } = tempRoot(t);
  const profileDir = join(root, 'codex', 'primary');
  mkdirSync(profileDir, { recursive: true });
  const authPath = join(profileDir, 'auth.json');
  const authContent = '{"note":"fixture-not-a-real-token","refresh_token":"fixture-refresh-value"}';
  writeFileSync(authPath, authContent);
  const beforeMtime = statSync(authPath).mtimeMs;

  const first = initProfileDirectory({
    profilesRoot: root,
    provider: 'codex',
    profileDir: 'codex/primary',
    sessionShareMode: 'isolated',
  });
  assert.equal(first.provider, 'codex');
  assert.equal(first.existed, true);
  assert.equal(first.codexHome, first.profileDir);
  assert.equal(first.env['CODEX_HOME'], first.profileDir);
  assert.equal(first.sessions?.mode, 'isolated');
  assert.equal(first.sessions?.strategy, 'directory');
  assert.equal(first.sessions?.target, null);
  assert.ok(existsSync(join(first.profileDir, 'sessions')));
  assert.equal(lstatSync(join(first.profileDir, 'sessions')).isSymbolicLink(), false);
  // 不创建/不覆盖登录态文件：auth.json 字节与 mtime 都不变。
  assert.equal(readFileSync(authPath, 'utf8'), authContent);
  assert.equal(statSync(authPath).mtimeMs, beforeMtime);

  const second = initProfileDirectory({
    profilesRoot: root,
    provider: 'codex',
    profileDir: 'codex/primary',
    sessionShareMode: 'isolated',
  });
  assert.equal(second.existed, true);
  assert.equal(second.sessions?.mode, 'isolated');
  assert.equal(readFileSync(authPath, 'utf8'), authContent);

  // 全新 Profile 不会凭空生成 auth.json。
  const fresh = initProfileDirectory({
    profilesRoot: root,
    provider: 'codex',
    profileDir: 'codex/fresh',
    sessionShareMode: 'isolated',
  });
  assert.equal(existsSync(join(fresh.profileDir, 'auth.json')), false);
});

test('TAN-11213 Codex 共享 sessions：Windows Junction / POSIX 软链真实可用且幂等', (t) => {
  const { root } = tempRoot(t);
  const first = initProfileDirectory({
    profilesRoot: root,
    provider: 'codex',
    profileDir: 'codex/shared-a',
    sessionShareMode: 'shared',
  });
  const expectedStrategy = process.platform === 'win32' ? 'junction' : 'symlink';
  assert.equal(first.sessions?.mode, 'shared');
  assert.equal(first.sessions?.strategy, expectedStrategy);
  const sessionsA = first.sessions?.path ?? '';
  const shared = first.sessions?.target ?? '';
  assert.equal(shared, join(root, '_shared', 'codex', 'sessions'));
  assert.equal(lstatSync(sessionsA).isSymbolicLink(), true, 'sessions 必须是链接/Junction');

  // 通过 A 的 sessions 写入 → 在共享目录可见；第二个 Profile 立刻能读到。
  const rollout = '{"type":"session_meta","id":"rollout-a"}';
  writeFileSync(join(sessionsA, 'rollout-a.jsonl'), rollout);
  assert.equal(readFileSync(join(shared, 'rollout-a.jsonl'), 'utf8'), rollout);

  const second = initProfileDirectory({
    profilesRoot: root,
    provider: 'codex',
    profileDir: 'codex/shared-b',
    sessionShareMode: 'shared',
  });
  assert.equal(second.sessions?.strategy, expectedStrategy);
  const sessionsB = second.sessions?.path ?? '';
  assert.equal(readFileSync(join(sessionsB, 'rollout-a.jsonl'), 'utf8'), rollout);
  writeFileSync(join(sessionsB, 'rollout-b.jsonl'), '{"id":"rollout-b"}');
  assert.equal(readFileSync(join(sessionsA, 'rollout-b.jsonl'), 'utf8'), '{"id":"rollout-b"}');

  // 已存在的正确链接再次初始化不重建、不报错。
  const again = initProfileDirectory({
    profilesRoot: root,
    provider: 'codex',
    profileDir: 'codex/shared-a',
    sessionShareMode: 'shared',
  });
  assert.equal(again.sessions?.strategy, 'existing');
  assert.equal(again.sessions?.mode, 'shared');

  // 两个 Profile 仍是各自独立目录、各自独立的 CODEX_HOME。
  assert.notEqual(first.profileDir, second.profileDir);
  assert.notEqual(first.codexHome, second.codexHome);
});

test('TAN-11213 共享 sessions 降级同步：软链/Junction 不可用时复制缺失文件且不覆盖', (t) => {
  const { root } = tempRoot(t);
  const shared = join(root, '_shared', 'codex', 'sessions');
  mkdirSync(shared, { recursive: true });
  writeFileSync(join(shared, 'from-shared.jsonl'), 'shared-original');
  const failLink = (): never => {
    throw new Error('simulated EPERM');
  };

  const first = initProfileDirectory({
    profilesRoot: root,
    provider: 'codex',
    profileDir: 'codex/fallback',
    sessionShareMode: 'shared',
    createDirectoryLink: failLink,
  });
  assert.equal(first.sessions?.strategy, 'copy');
  assert.equal(first.sessions?.copiedFiles, 1);
  const sessionsPath = first.sessions?.path ?? '';
  assert.equal(lstatSync(sessionsPath).isSymbolicLink(), false);
  assert.equal(readFileSync(join(sessionsPath, 'from-shared.jsonl'), 'utf8'), 'shared-original');

  // 本地文件不被覆盖，只补共享目录中新增的缺失文件。
  writeFileSync(join(sessionsPath, 'from-shared.jsonl'), 'local-kept');
  writeFileSync(join(sessionsPath, 'local-only.jsonl'), 'local-only');
  writeFileSync(join(shared, 'from-shared.jsonl'), 'shared-newer-but-should-not-overwrite');
  writeFileSync(join(shared, 'late-shared.jsonl'), 'late');
  const second = initProfileDirectory({
    profilesRoot: root,
    provider: 'codex',
    profileDir: 'codex/fallback',
    sessionShareMode: 'shared',
    createDirectoryLink: failLink,
  });
  assert.equal(second.sessions?.strategy, 'copy');
  assert.equal(second.sessions?.copiedFiles, 1);
  assert.equal(readFileSync(join(sessionsPath, 'from-shared.jsonl'), 'utf8'), 'local-kept');
  assert.equal(readFileSync(join(sessionsPath, 'local-only.jsonl'), 'utf8'), 'local-only');
  assert.equal(readFileSync(join(sessionsPath, 'late-shared.jsonl'), 'utf8'), 'late');

  // 直接调用同步工具也只复制缺失文件。
  writeFileSync(join(shared, 'third.jsonl'), 'third');
  assert.equal(syncSessionDirectory(shared, sessionsPath), 1);
  assert.equal(syncSessionDirectory(shared, sessionsPath), 0);
});

test('TAN-11213 共享 sessions 冲突：已指向其它目录的链接必须拒绝而不是覆盖', (t) => {
  const { base, root } = tempRoot(t);
  const profileDir = join(root, 'codex', 'conflict');
  mkdirSync(profileDir, { recursive: true });
  const other = join(base, 'someone-else-sessions');
  mkdirSync(other, { recursive: true });
  const link = join(profileDir, 'sessions');
  dirLink(other, link);

  expectCode(
    () =>
      initProfileDirectory({
        profilesRoot: root,
        provider: 'codex',
        profileDir: 'codex/conflict',
        sessionShareMode: 'shared',
      }),
    'SESSION_LINK_CONFLICT',
  );
  // 原链接仍指向原目录（没有产生半成品覆盖）。
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.equal(canonicalPathKey(realpathSync(link)), canonicalPathKey(realpathSync(other)));
});

test('TAN-11213 Antigravity 独立配置目录：每个 Profile 各自 .gemini，无凭据文件生成', (t) => {
  const { root } = tempRoot(t);
  const first = initProfileDirectory({
    profilesRoot: root,
    provider: 'antigravity',
    profileDir: 'antigravity/main',
    sessionShareMode: 'isolated',
  });
  assert.equal(first.sessions, null);
  assert.equal(first.codexHome, null);
  assert.equal(first.configDir, join(first.profileDir, '.gemini'));
  assert.equal(first.launchHome, first.profileDir);
  assert.equal(first.env['ANTIGRAVITY_CONFIG_DIR'], first.configDir);
  assert.equal(first.env['GEMINI_HOME'], first.configDir);
  assert.ok(existsSync(join(first.configDir, 'antigravity-cli')));
  assert.ok(existsSync(join(first.configDir, 'config')));
  assert.equal(existsSync(join(first.profileDir, 'auth.json')), false);

  const second = initProfileDirectory({
    profilesRoot: root,
    provider: 'antigravity',
    profileDir: 'antigravity/second',
    sessionShareMode: 'isolated',
  });
  assert.notEqual(first.configDir, second.configDir);
  writeFileSync(join(first.configDir, 'antigravity-cli', 'settings.json'), '{"theme":"x"}');
  assert.equal(existsSync(join(second.configDir, 'antigravity-cli', 'settings.json')), false);
});
