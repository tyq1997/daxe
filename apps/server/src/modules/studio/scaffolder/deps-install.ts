import { spawn, spawnSync } from 'node:child_process';
import type { PackageManager } from '@daex/studio-core';

export interface InstallLogEntry {
  stream: 'stdout' | 'stderr' | 'system';
  line: string;
  timestamp: string;
}

export interface InstallDependenciesResult {
  ok: boolean;
  packageManager: PackageManager;
  exitCode: number | null;
  durationMs: number;
  skipped?: boolean;
  error?: string;
}

export type InstallRunner = (input: {
  cwd: string;
  packageManager: Extract<PackageManager, 'pnpm' | 'npm' | 'yarn' | 'bun'>;
  args: readonly string[];
  onLog: (entry: InstallLogEntry) => void;
  signal?: AbortSignal;
  timeoutMs: number;
}) => Promise<{ ok: boolean; exitCode: number | null; error?: string }>;

export interface InstallDependenciesOptions {
  onLog?: (entry: InstallLogEntry) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
  installRunner?: InstallRunner;
}

const DEFAULT_INSTALL_TIMEOUT_MS = 5 * 60 * 1000;

const INSTALL_ARGS: Readonly<
  Record<Extract<PackageManager, 'pnpm' | 'npm' | 'yarn' | 'bun'>, readonly string[]>
> = {
  pnpm: ['install', '--prefer-offline'],
  npm: ['install', '--no-audit', '--no-fund'],
  yarn: ['install'],
  bun: ['install'],
};

function sanitizeInstallEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, CI: 'true' };
  for (const key of Object.keys(env)) {
    if (key.startsWith('DAEX_')) {
      delete env[key];
    }
  }
  return env;
}

function killProcessTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // 进程已退出
  }
}

export const defaultInstallRunner: InstallRunner = ({
  cwd,
  packageManager,
  args,
  onLog,
  signal,
  timeoutMs,
}) =>
  new Promise((resolveRun) => {
    const isWinCmd =
      process.platform === 'win32' &&
      (packageManager === 'pnpm' || packageManager === 'npm' || packageManager === 'yarn');
    const command = isWinCmd ? 'cmd.exe' : packageManager;
    const finalArgs = isWinCmd ? ['/d', '/s', '/c', packageManager, ...args] : [...args];

    let child;
    try {
      child = spawn(command, finalArgs, {
        cwd,
        env: sanitizeInstallEnv(),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolveRun({
        ok: false,
        exitCode: null,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    let settled = false;
    let abortedOrTimedOut: string | undefined;

    const finish = (result: { ok: boolean; exitCode: number | null; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolveRun(result);
    };

    const onAbort = () => {
      abortedOrTimedOut = '依赖安装已取消';
      killProcessTree(child.pid);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      abortedOrTimedOut = `依赖安装超时（>${timeoutMs}ms）`;
      killProcessTree(child.pid);
    }, timeoutMs);

    const bindLines = (stream: 'stdout' | 'stderr', readable: NodeJS.ReadableStream | null) => {
      if (!readable) return;
      let remainder = '';
      readable.setEncoding('utf8');
      readable.on('data', (chunk: string) => {
        remainder += chunk;
        const lines = remainder.split(/\r?\n/);
        remainder = lines.pop() ?? '';
        for (const line of lines) {
          if (line.length > 0) {
            onLog({ stream, line, timestamp: new Date().toISOString() });
          }
        }
      });
      readable.on('end', () => {
        if (remainder.length > 0) {
          onLog({ stream, line: remainder, timestamp: new Date().toISOString() });
        }
      });
    };

    bindLines('stdout', child.stdout);
    bindLines('stderr', child.stderr);

    child.once('error', (error) => {
      finish({ ok: false, exitCode: null, error: error.message });
    });

    child.once('close', (code) => {
      if (abortedOrTimedOut) {
        finish({ ok: false, exitCode: code, error: abortedOrTimedOut });
        return;
      }
      finish({
        ok: code === 0,
        exitCode: code,
        ...(code === 0 ? {} : { error: `${packageManager} install 退出码：${code ?? 'null'}` }),
      });
    });
  });

/** 在目标项目目录执行受白名单约束的依赖安装，并实时输出日志流。 */
export async function installProjectDependencies(
  targetDir: string,
  packageManager: PackageManager,
  options: InstallDependenciesOptions = {},
): Promise<InstallDependenciesResult> {
  const startedAt = Date.now();
  if (packageManager === 'none' || packageManager === 'custom') {
    return {
      ok: true,
      packageManager,
      exitCode: 0,
      durationMs: 0,
      skipped: true,
    };
  }

  const args = INSTALL_ARGS[packageManager];
  const onLog = options.onLog ?? (() => undefined);
  onLog({
    stream: 'system',
    line: `正在使用 ${packageManager} 安装项目依赖...`,
    timestamp: new Date().toISOString(),
  });

  const runner = options.installRunner ?? defaultInstallRunner;
  const result = await runner({
    cwd: targetDir,
    packageManager,
    args,
    onLog,
    ...(options.signal ? { signal: options.signal } : {}),
    timeoutMs: options.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS,
  });

  const durationMs = Date.now() - startedAt;
  onLog({
    stream: result.ok ? 'system' : 'stderr',
    line: result.ok
      ? `依赖安装完成（${durationMs}ms）`
      : `依赖安装失败：${result.error ?? '未知错误'}`,
    timestamp: new Date().toISOString(),
  });

  return {
    ok: result.ok,
    packageManager,
    exitCode: result.exitCode,
    durationMs,
    ...(result.error ? { error: result.error } : {}),
  };
}
