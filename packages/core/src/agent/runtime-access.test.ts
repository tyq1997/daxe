import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  RuntimeAccessError,
  assertCwdAllowed,
  canonicalizeFsPath,
  extractRuntimeAccess,
  isPathInside,
  resolveAgentAccess,
  withRuntimeAccess,
} from './runtime-access.ts';

test('TAN-11067：接入模式与 MCP 工具通道分别保存与解析', () => {
  const config = withRuntimeAccess(undefined, {
    accessMode: 'acp',
    mcpChannel: 'native',
    allowedDirs: ['/work/acp'],
    protocolVersion: 1,
  });
  assert.deepEqual(config['runtime'], {
    accessMode: 'acp',
    mcpChannel: 'native',
    allowedDirs: ['/work/acp'],
    protocolVersion: 1,
  });
  const access = resolveAgentAccess('acp', config);
  assert.equal(access.accessMode, 'acp');
  assert.equal(access.mcpChannel, 'native');
  assert.deepEqual(access.allowedDirs, ['/work/acp']);
});

test('TAN-11067：旧实例按 adapterType 推导，external 默认授权 Worker', () => {
  assert.deepEqual(resolveAgentAccess('dsh', {}), {
    adapterType: 'dsh',
    accessMode: 'installed-cli',
    mcpChannel: 'none',
  });
  assert.deepEqual(resolveAgentAccess('external', {}), {
    adapterType: 'external',
    accessMode: 'authorized-worker',
    mcpChannel: 'bridge',
  });
});

test('TAN-11067：模式/通道冲突给出明确错误，不静默降级', () => {
  assert.throws(
    () => resolveAgentAccess('codex', { runtime: { accessMode: 'acp', mcpChannel: 'none' } }),
    (error: unknown) => error instanceof RuntimeAccessError && error.code === 'INVALID_ACCESS_MODE',
  );
  assert.throws(
    () =>
      resolveAgentAccess('external', {
        runtime: { accessMode: 'authorized-worker', mcpChannel: 'none' },
      }),
    (error: unknown) => error instanceof RuntimeAccessError && error.code === 'INVALID_MCP_CHANNEL',
  );
  assert.throws(
    () => extractRuntimeAccess({ runtime: { accessMode: 'nope' } }),
    (error: unknown) => error instanceof RuntimeAccessError,
  );
});

test('TAN-11067：受限 cwd 按路径边界匹配，越界明确失败', () => {
  assert.doesNotThrow(() => assertCwdAllowed('/work/a/sub', ['/work/a']));
  assert.doesNotThrow(() => assertCwdAllowed(undefined, ['/work/a']));
  assert.throws(
    () => assertCwdAllowed('/work/abc', ['/work/a']),
    (error: unknown) => error instanceof RuntimeAccessError && error.code === 'CWD_NOT_ALLOWED',
  );
  assert.throws(
    () => assertCwdAllowed('relative/path', ['/work/a']),
    (error: unknown) => error instanceof RuntimeAccessError && /绝对路径/.test(error.message),
  );
});

test('TAN-11067 返修：Windows 大小写与根目录边界按 OS 行为处理', () => {
  const root = process.platform === 'win32' ? 'C:\\' : '/';
  assert.ok(isPathInside(canonicalizeFsPath(join(root, 'work', 'a')), canonicalizeFsPath(root)));
  assert.equal(
    isPathInside(canonicalizeFsPath(join(root, 'work')), canonicalizeFsPath(root)),
    true,
    '根目录不能被双 sep 误判为越界',
  );
  if (process.platform === 'win32') {
    // Windows 文件系统大小写不敏感：授权目录与实际落点大小写不同仍应放行。
    const allowed = 'C:\\Work\\C12';
    const actual = 'c:\\work\\c12\\sub';
    assert.doesNotThrow(() => assertCwdAllowed(actual, [allowed]));
    assert.equal(canonicalizeFsPath(allowed), canonicalizeFsPath(actual.replace(/\\sub$/, '')));
  }
});

test('TAN-11067 返修：符号链接/联接以真实落点判定，链接逃逸被拒绝', () => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-c12-cwd-'));
  try {
    const inside = join(dir, 'inside');
    const outside = join(dir, 'outside');
    mkdirSync(inside);
    mkdirSync(outside);
    const link = join(dir, 'link-to-outside');
    try {
      symlinkSync(outside, link, 'dir');
    } catch {
      return; // 某些环境禁止创建符号链接；跳过而不误报失败。
    }
    assert.equal(canonicalizeFsPath(link), canonicalizeFsPath(outside));
    assert.throws(
      () => assertCwdAllowed(link, [inside]),
      (error: unknown) => error instanceof RuntimeAccessError && error.code === 'CWD_NOT_ALLOWED',
    );
    assert.doesNotThrow(() => assertCwdAllowed(link, [outside]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
