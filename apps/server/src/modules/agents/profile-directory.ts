/**
 * TAN-11213：Profile 本地目录隔离工具。
 *
 * 安全要点：
 * - 所有 profileDir 必须严格落在 profilesRoot 内（按 realpath 校验，拦截 `..` 与软链逃逸）；
 * - 绝不创建/拷贝/覆盖 `auth.json` 等登录态文件 —— OAuth Refresh Token 由原生 CLI 自己轮换；
 * - Codex 的 `sessions/` 可按需映射到共享目录：POSIX 软链、Windows Junction；
 *   两者都不可用时降级为「只复制缺失文件」的同步目录（不删除、不覆盖已有会话文件）。
 */
import {
  constants as fsConstants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { AccountProvider, SessionShareMode } from '@daex/core';
import { AccountRelayError } from './account-relay-errors.ts';

const MAX_PROFILE_DIR_LENGTH = 1024;

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** 用于目录唯一性/重叠比较的规范键：Windows 大小写不敏感，统一小写。 */
export function canonicalPathKey(path: string): string {
  const normalized = resolve(path).replace(/[\\/]+$/, '') || resolve(path);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** 两个路径是否相同或互为父子目录（规范化后按路径段比较，防 /a/b 与 /a/bc 误判）。 */
export function pathsOverlap(left: string, right: string): boolean {
  const a = canonicalPathKey(left);
  const b = canonicalPathKey(right);
  if (a === b) return true;
  const relAB = relative(a, b);
  if (relAB && !relAB.startsWith('..') && !isAbsolute(relAB)) return true;
  const relBA = relative(b, a);
  return Boolean(relBA) && !relBA.startsWith('..') && !isAbsolute(relBA);
}

interface RealPathInfo {
  path: string;
  exists: boolean;
}

/**
 * 解析真实路径：目标不存在时，逐级向上找到最近的存在祖先并用 realpath 解析，
 * 再把剩余不存在的路径段拼回去。这样即使中间某一级是逃逸软链也能被识别。
 */
function resolveRealPath(path: string): RealPathInfo {
  let cursor = resolve(path);
  const suffix: string[] = [];
  for (let depth = 0; depth < 10_000; depth += 1) {
    try {
      const real = realpathSync(cursor);
      if (suffix.length === 0) return { path: real, exists: true };
      const ancestor = statSync(real);
      if (!ancestor.isDirectory()) {
        throw new AccountRelayError('PATH_CONFLICT', 'profileDir 的上级路径不是目录');
      }
      return { path: resolve(real, ...suffix.reverse()), exists: false };
    } catch (error) {
      if (error instanceof AccountRelayError) throw error;
      const parent = dirname(cursor);
      if (parent === cursor) return { path: resolve(path), exists: false };
      suffix.push(basename(cursor));
      cursor = parent;
    }
  }
  throw new AccountRelayError('INVALID_PATH', 'profileDir 路径层级过深');
}

/**
 * 校验并解析 profileDir 到真实绝对路径。
 * - 相对路径按 profilesRoot 解析；绝对路径必须已在 root 内；
 * - 拒绝 root 本身、软链逃逸、现有文件冲突、控制字符。
 */
export function resolveProfileDirectory(profilesRoot: string, profileDir: string): string {
  if (typeof profileDir !== 'string') {
    throw new AccountRelayError('INVALID_PATH', 'profileDir 必须是字符串');
  }
  const raw = profileDir.trim();
  if (!raw) throw new AccountRelayError('INVALID_PATH', 'profileDir 不能为空');
  if (raw.length > MAX_PROFILE_DIR_LENGTH) {
    throw new AccountRelayError('INVALID_PATH', 'profileDir 过长');
  }
  if (hasControlChars(raw)) {
    throw new AccountRelayError('INVALID_PATH', 'profileDir 不能包含控制字符');
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
    throw new AccountRelayError('INVALID_PATH', 'profileDir 不能是 URL');
  }
  if (typeof profilesRoot !== 'string' || !profilesRoot.trim()) {
    throw new AccountRelayError('INVALID_PATH', 'profilesRoot 未配置');
  }

  const rootAbs = resolve(profilesRoot);
  const rootReal = resolveRealPath(rootAbs);
  if (rootReal.exists && !statSync(rootReal.path).isDirectory()) {
    throw new AccountRelayError('PATH_CONFLICT', 'profilesRoot 不是目录');
  }
  const lexical = isAbsolute(raw) ? resolve(raw) : resolve(rootAbs, raw);
  const target = resolveRealPath(lexical);

  if (canonicalPathKey(target.path) === canonicalPathKey(rootReal.path)) {
    throw new AccountRelayError('INVALID_PATH', 'profileDir 不能指向 profiles 根目录本身');
  }
  const rel = relative(rootReal.path, target.path);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new AccountRelayError('PATH_ESCAPE', 'profileDir 越界：必须位于 profilesRoot 内');
  }
  if (target.exists && !statSync(target.path).isDirectory()) {
    throw new AccountRelayError('PATH_CONFLICT', 'profileDir 已存在但不是目录');
  }
  return target.path;
}

export interface ProfileDirectoryInspection {
  ok: boolean;
  resolved: string | null;
  code: string | null;
  message: string | null;
  exists: boolean;
  isDirectory: boolean;
}

/** 只读校验（不创建目录），供目录校验接口/测试使用。 */
export function inspectProfileDirectory(
  profilesRoot: string,
  profileDir: string,
): ProfileDirectoryInspection {
  try {
    const resolved = resolveProfileDirectory(profilesRoot, profileDir);
    const exists = existsSync(resolved);
    const isDirectory = exists && statSync(resolved).isDirectory();
    return { ok: true, resolved, code: null, message: null, exists, isDirectory };
  } catch (error) {
    if (error instanceof AccountRelayError) {
      return {
        ok: false,
        resolved: null,
        code: error.code,
        message: error.message,
        exists: false,
        isDirectory: false,
      };
    }
    throw error;
  }
}

function defaultCreateDirectoryLink(target: string, linkPath: string): 'symlink' | 'junction' {
  if (process.platform === 'win32') {
    // Windows 上目录 Junction 不需要管理员/开发者模式，且同样让原生 CLI 透明读写。
    symlinkSync(target, linkPath, 'junction');
    return 'junction';
  }
  symlinkSync(target, linkPath, 'dir');
  return 'symlink';
}

/**
 * 降级同步：把共享 sessions 中「目标目录还没有」的普通文件复制过去。
 * - 不覆盖已有文件（保留本账号已有会话）；
 * - 不跟随软链、不删除任何文件；
 * - 返回本次新复制的文件数。
 */
export function syncSessionDirectory(source: string, destination: string): number {
  if (!existsSync(source)) return 0;
  mkdirSync(destination, { recursive: true });
  let copied = 0;
  const walk = (from: string, to: string): void => {
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      const sourcePath = join(from, entry.name);
      const destinationPath = join(to, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        mkdirSync(destinationPath, { recursive: true });
        walk(sourcePath, destinationPath);
        continue;
      }
      if (!entry.isFile()) continue;
      if (existsSync(destinationPath)) continue;
      try {
        copyFileSync(sourcePath, destinationPath, fsConstants.COPYFILE_EXCL);
        copied += 1;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
  };
  walk(source, destination);
  return copied;
}

export interface ProfileDirectoryInitOptions {
  profilesRoot: string;
  provider: AccountProvider;
  profileDir: string;
  sessionShareMode: SessionShareMode;
  /** 共享 sessions 目录（默认 `<profilesRoot>/_shared/<provider>/sessions`），必须在 profilesRoot 内。 */
  sharedSessionsDir?: string;
  /** 测试注入：模拟软链失败以验证降级复制。 */
  createDirectoryLink?: (target: string, linkPath: string) => 'symlink' | 'junction';
}

export interface CodexSessionsInitResult {
  mode: 'shared' | 'isolated';
  /** `<profileDir>/sessions` 的绝对路径。 */
  path: string;
  /** 仅 shared 模式有值：共享 sessions 的绝对路径。 */
  target: string | null;
  strategy: 'directory' | 'symlink' | 'junction' | 'copy' | 'existing';
  /** 降级复制时新复制的文件数。 */
  copiedFiles: number;
}

export interface ProfileDirectoryInitResult {
  provider: AccountProvider;
  /** 校验后的真实绝对目录。 */
  profileDir: string;
  /** 本次调用前目录是否已存在。 */
  existed: boolean;
  /** Codex 专用：`CODEX_HOME`。 */
  codexHome: string | null;
  /** 该 provider 的隔离配置目录（Antigravity 为 `<profileDir>/.gemini`）。 */
  configDir: string;
  /** 仅包含隔离所需的非敏感环境变量建议，不含任何凭据。 */
  env: Record<string, string>;
  /** Antigravity 建议的隔离子进程 HOME；其它 provider 为 null。 */
  launchHome: string | null;
  /** 仅 Codex 有 sessions 映射。 */
  sessions: CodexSessionsInitResult | null;
}

type SessionsPathState =
  | { kind: 'missing' }
  | { kind: 'link'; target: string | null }
  | { kind: 'directory'; entries: string[] }
  | { kind: 'file' };

function inspectSessionsPath(sessionsPath: string): SessionsPathState {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(sessionsPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
    throw error;
  }
  if (stat.isSymbolicLink()) {
    let target: string | null = null;
    try {
      target = realpathSync(sessionsPath);
    } catch {
      target = null;
    }
    return { kind: 'link', target };
  }
  if (stat.isDirectory()) return { kind: 'directory', entries: readdirSync(sessionsPath) };
  return { kind: 'file' };
}

function initCodexSessions(
  profileDir: string,
  profilesRoot: string,
  provider: AccountProvider,
  options: ProfileDirectoryInitOptions,
): CodexSessionsInitResult {
  const sessionsPath = join(profileDir, 'sessions');
  const state = inspectSessionsPath(sessionsPath);

  if (options.sessionShareMode === 'isolated') {
    if (state.kind === 'link') {
      throw new AccountRelayError(
        'SESSION_LINK_CONFLICT',
        'isolated 模式下 sessions 仍是共享链接；请先人工迁移并移除旧链接',
      );
    }
    if (state.kind === 'file') {
      throw new AccountRelayError('PATH_CONFLICT', 'profileDir 下的 sessions 不是目录');
    }
    mkdirSync(sessionsPath, { recursive: true });
    return {
      mode: 'isolated',
      path: sessionsPath,
      target: null,
      strategy: 'directory',
      copiedFiles: 0,
    };
  }

  // shared 模式
  const sharedCandidate = options.sharedSessionsDir ?? join('_shared', provider, 'sessions');
  let sharedDir: string;
  try {
    sharedDir = resolveProfileDirectory(profilesRoot, sharedCandidate);
  } catch (error) {
    if (error instanceof AccountRelayError) {
      throw new AccountRelayError(
        error.code,
        `共享 sessions 目录非法：${error.message}`,
        error.status,
      );
    }
    throw error;
  }
  mkdirSync(sharedDir, { recursive: true });

  if (state.kind === 'file') {
    throw new AccountRelayError('PATH_CONFLICT', 'profileDir 下的 sessions 不是目录');
  }
  if (state.kind === 'link') {
    if (state.target && canonicalPathKey(state.target) === canonicalPathKey(sharedDir)) {
      return {
        mode: 'shared',
        path: sessionsPath,
        target: sharedDir,
        strategy: 'existing',
        copiedFiles: 0,
      };
    }
    throw new AccountRelayError(
      'SESSION_LINK_CONFLICT',
      'sessions 已指向其他目录，拒绝覆盖已有链接',
    );
  }
  if (state.kind === 'directory' && state.entries.length > 0) {
    // 降级同步：已有本地独立 sessions，复制共享目录中缺失的会话文件。
    const copiedFiles = syncSessionDirectory(sharedDir, sessionsPath);
    return { mode: 'shared', path: sessionsPath, target: sharedDir, strategy: 'copy', copiedFiles };
  }
  if (state.kind === 'directory') {
    // 空目录可安全替换为链接。
    rmdirSync(sessionsPath);
  }

  const createLink = options.createDirectoryLink ?? defaultCreateDirectoryLink;
  try {
    const strategy = createLink(sharedDir, sessionsPath);
    // 验证链接确实指向共享目录。
    const linkedTarget = realpathSync(sessionsPath);
    if (canonicalPathKey(linkedTarget) !== canonicalPathKey(sharedDir)) {
      throw new Error('session link verification failed');
    }
    return { mode: 'shared', path: sessionsPath, target: sharedDir, strategy, copiedFiles: 0 };
  } catch {
    // 清理创建到一半的链接，回退到本地目录 + 复制缺失文件。
    try {
      const partial = lstatSync(sessionsPath);
      if (partial.isSymbolicLink()) unlinkSync(sessionsPath);
    } catch {
      /* 链接未创建 */
    }
    mkdirSync(sessionsPath, { recursive: true });
    const copiedFiles = syncSessionDirectory(sharedDir, sessionsPath);
    return { mode: 'shared', path: sessionsPath, target: sharedDir, strategy: 'copy', copiedFiles };
  }
}

/**
 * 初始化 Profile 目录（幂等）：
 * - Codex：创建独立 CODEX_HOME（`profileDir`）与 `sessions/`（按共享模式链接/复制）；
 * - Antigravity：创建 `<profileDir>/.gemini/{antigravity-cli,config}` 独立配置目录；
 * - 永不触碰/创建/覆盖 auth.json（Refresh Token 由原生 CLI 轮换）。
 */
export function initProfileDirectory(
  options: ProfileDirectoryInitOptions,
): ProfileDirectoryInitResult {
  const profileDir = resolveProfileDirectory(options.profilesRoot, options.profileDir);
  const existed = existsSync(profileDir);
  mkdirSync(profileDir, { recursive: true });

  let codexHome: string | null = null;
  let configDir = profileDir;
  let env: Record<string, string> = {};
  let launchHome: string | null = null;
  let sessions: CodexSessionsInitResult | null = null;

  if (options.provider === 'codex') {
    codexHome = profileDir;
    env = { CODEX_HOME: profileDir };
    sessions = initCodexSessions(profileDir, options.profilesRoot, options.provider, options);
  } else if (options.provider === 'antigravity') {
    configDir = join(profileDir, '.gemini');
    mkdirSync(join(configDir, 'antigravity-cli'), { recursive: true });
    mkdirSync(join(configDir, 'config'), { recursive: true });
    env = { ANTIGRAVITY_CONFIG_DIR: configDir, GEMINI_HOME: configDir };
    launchHome = profileDir;
  } else if (options.provider === 'claude') {
    env = { CLAUDE_CONFIG_DIR: profileDir };
  }

  return {
    provider: options.provider,
    profileDir,
    existed,
    codexHome,
    configDir,
    env,
    launchHome,
    sessions,
  };
}
