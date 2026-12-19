import { spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface GitResult {
  status: number;
  stdout: string;
  stderr: string;
}

export type GitRunner = (args: string[], cwd: string) => GitResult;

/**
 * 默认 runner：把 stdout/stderr 重定向到临时文件再读回。
 * 不用管道——受限沙箱里管道会 EPERM，而文件描述符重定向可用。
 */
export const defaultGitRunner: GitRunner = (args, cwd) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-git-'));
  const outPath = join(dir, 'out');
  const errPath = join(dir, 'err');
  const outFd = openSync(outPath, 'w');
  const errFd = openSync(errPath, 'w');
  try {
    const result = spawnSync('git', args, {
      cwd,
      timeout: 30_000,
      windowsHide: true,
      stdio: ['ignore', outFd, errFd],
    });
    const stdout = readFileSync(outPath, 'utf8').trim();
    const stderr = readFileSync(errPath, 'utf8').trim();
    return {
      status: result.status ?? (result.error ? -1 : 0),
      stdout,
      stderr: stderr || result.error?.message || '',
    };
  } finally {
    closeSync(outFd);
    closeSync(errFd);
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 10 });
  }
};

let runner: GitRunner = defaultGitRunner;

/** 测试注入（例如用内存实现替掉真实 git）。 */
export function setGitRunner(next: GitRunner | null): void {
  runner = next ?? defaultGitRunner;
}

/** 统一 git 调用：不经过 shell，超时保护。 */
export function git(args: string[], cwd: string): GitResult {
  return runner(args, cwd);
}

export function isGitRepo(cwd: string): boolean {
  return git(['rev-parse', '--is-inside-work-tree'], cwd).stdout === 'true';
}

/** 脏工作区保护：返回未提交文件列表（空 = 干净）。 */
export function dirtyFiles(cwd: string): string[] {
  const result = git(['status', '--porcelain'], cwd);
  if (result.status !== 0) return [];
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

export interface PrepareResult {
  ok: boolean;
  branch?: string;
  dirty?: string[];
  error?: string;
}

/**
 * 准备工作区：必须是 git 仓库，工作区必须干净（脏工作区不覆盖、不 stash，直接拒绝）。
 * 分支已存在则切过去，否则从当前 HEAD 新建。
 */
export function prepareWorkspace(cwd: string, branch: string): PrepareResult {
  if (!isGitRepo(cwd)) return { ok: false, error: `不是 git 仓库：${cwd}` };

  const dirty = dirtyFiles(cwd);
  if (dirty.length > 0) {
    return { ok: false, dirty, error: `工作区有未提交改动（${dirty.length} 个文件），请先提交或清理` };
  }

  const exists = git(['rev-parse', '--verify', '--quiet', branch], cwd).status === 0;
  const checkout = exists ? git(['checkout', branch], cwd) : git(['checkout', '-b', branch], cwd);
  if (checkout.status !== 0) {
    return { ok: false, error: `切换分支失败：${checkout.stderr || checkout.stdout}` };
  }
  return { ok: true, branch };
}

/** 当前分支名（detached 时返回 HEAD）。 */
export function currentBranch(cwd: string): string {
  return git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd).stdout || 'HEAD';
}

/** 把工作区改动提交到当前分支；无改动/提交失败返回 null。 */
export function commitWorkspace(cwd: string, message: string): string | null {
  if (dirtyFiles(cwd).length === 0) return null;
  const add = git(['add', '-A'], cwd);
  if (add.status !== 0) return null;
  const commit = git(['commit', '-m', message], cwd);
  if (commit.status !== 0) return null;
  return git(['rev-parse', 'HEAD'], cwd).stdout || null;
}

/** 未提交改动 + 相对基线的 diff（用于产物回写）。 */
export function captureDiff(cwd: string, base = 'HEAD'): string {
  const diff = git(['diff', base], cwd).stdout;
  const untracked = git(['ls-files', '--others', '--exclude-standard'], cwd).stdout;
  const parts = [diff];
  if (untracked) {
    parts.push(`# untracked\n${untracked}`);
  }
  return parts.filter(Boolean).join('\n').slice(0, 512 * 1024);
}

/** 分支名：`daex/<issue>-<slug>`，slug 只保留安全字符。 */
export function branchNameFor(issueIdentifier: string, title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return `daex/${issueIdentifier}-${slug || 'run'}`;
}