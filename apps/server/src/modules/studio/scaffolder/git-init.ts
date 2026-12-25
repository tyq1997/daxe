import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export interface GitCommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

export type GitRunner = (cwd: string, args: readonly string[]) => Promise<GitCommandResult>;

export interface GitInitResult {
  initialized: boolean;
  skipped: boolean;
  reason?: string;
  branch?: string;
  commitSha?: string | null;
  error?: string;
}

export interface InitGitOptions {
  defaultBranch?: string;
  gitRunner?: GitRunner;
  timeoutMs?: number;
}

const DEFAULT_GIT_TIMEOUT_MS = 15_000;

export const defaultGitRunner: GitRunner = (cwd, args) =>
  new Promise<GitCommandResult>((resolveRun) => {
    execFile(
      'git',
      [...args],
      { cwd, timeout: DEFAULT_GIT_TIMEOUT_MS, windowsHide: true, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const code = typeof (error as { code?: unknown }).code === 'number'
            ? (error as { code: number }).code
            : null;
          resolveRun({
            ok: false,
            stdout: typeof stdout === 'string' ? stdout : '',
            stderr: (typeof stderr === 'string' ? stderr : '') || error.message,
            exitCode: code,
          });
          return;
        }
        resolveRun({
          ok: true,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
          exitCode: 0,
        });
      },
    );
  });

/** 初始化本地 Git 仓库并生成首提交（已存在 `.git` 时自动跳过）。 */
export async function initGitRepository(
  targetDir: string,
  commitMessage = 'chore: init project via Daxe Studio',
  options: InitGitOptions = {},
): Promise<GitInitResult> {
  if (existsSync(join(targetDir, '.git'))) {
    return { initialized: false, skipped: true, reason: 'already_git_repo' };
  }

  const run = options.gitRunner ?? defaultGitRunner;
  const branch = options.defaultBranch?.trim() || 'main';

  let initRes = await run(targetDir, ['init', '-b', branch]);
  if (!initRes.ok) {
    initRes = await run(targetDir, ['init']);
    if (!initRes.ok) {
      return {
        initialized: false,
        skipped: false,
        error: `git init 失败：${initRes.stderr.trim() || initRes.stdout.trim()}`,
      };
    }
  }

  const addRes = await run(targetDir, ['add', '-A']);
  if (!addRes.ok) {
    return {
      initialized: true,
      skipped: false,
      branch,
      commitSha: null,
      error: `git add 失败：${addRes.stderr.trim() || addRes.stdout.trim()}`,
    };
  }

  const nameCfg = await run(targetDir, ['config', 'user.name']);
  const emailCfg = await run(targetDir, ['config', 'user.email']);
  const identityArgs: string[] = [];
  if (!nameCfg.ok || !nameCfg.stdout.trim()) {
    identityArgs.push('-c', 'user.name=Daxe Studio');
  }
  if (!emailCfg.ok || !emailCfg.stdout.trim()) {
    identityArgs.push('-c', 'user.email=studio@daxe.local');
  }

  const commitRes = await run(targetDir, [...identityArgs, 'commit', '--allow-empty', '-m', commitMessage]);
  if (!commitRes.ok) {
    return {
      initialized: true,
      skipped: false,
      branch,
      commitSha: null,
      error: `git commit 失败：${commitRes.stderr.trim() || commitRes.stdout.trim()}`,
    };
  }

  const shaRes = await run(targetDir, ['rev-parse', 'HEAD']);
  return {
    initialized: true,
    skipped: false,
    branch,
    commitSha: shaRes.ok ? shaRes.stdout.trim() || null : null,
  };
}
