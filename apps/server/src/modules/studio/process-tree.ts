import { execFile, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

/** 判断 PID 当前是否仍然存活。 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    // Windows/POSIX 下权限不足表示进程存在，仅 ESRCH 代表进程已退出。
    return code === 'EPERM';
  }
}

export interface KillProcessTreeOptions {
  /** 强杀前先尝试优雅退出的等待时间（毫秒）。 */
  graceMs?: number;
  /** 等待进程树完全退出的最长超时（毫秒）。 */
  waitTimeoutMs?: number;
  /** 直接强制终止，跳过优雅等待。 */
  force?: boolean;
  /** 仅单测覆盖平台用，默认 `process.platform`。 */
  platform?: NodeJS.Platform;
  /** 仅单测覆盖命令执行用。 */
  execTaskkill?: (args: readonly string[]) => Promise<void>;
}

export interface KillProcessTreeResult {
  pid: number;
  exited: boolean;
  method: 'already-dead' | 'taskkill' | 'posix-group' | 'posix-pid';
}

function defaultExecTaskkill(args: readonly string[]): Promise<void> {
  return new Promise((resolve) => {
    execFile(
      'taskkill',
      [...args],
      { windowsHide: true, timeout: 5_000 },
      () => {
        // taskkill 在进程已退出时返回非 0（如 128），属于幂等场景，不视为异常。
        resolve();
      },
    );
  });
}

async function waitUntilPidDead(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (!isPidAlive(pid)) return true;
    await delay(50);
  }
  return !isPidAlive(pid);
}

/**
 * 彻底终止指定 PID 及其全部子进程树：
 * - Windows：优先温和终止后统一使用 `taskkill /PID <pid> /T /F` 兜底，杜绝孤儿 `node/vite/esbuild` 进程；
 * - POSIX：先对进程组 `-pid` 发 SIGTERM，超时后 SIGKILL（回退单 PID SIGKILL）。
 */
export async function killProcessTreeByPid(
  pid: number,
  options: KillProcessTreeOptions = {},
): Promise<KillProcessTreeResult> {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
    return { pid, exited: true, method: 'already-dead' };
  }
  const platform = options.platform ?? process.platform;
  const graceMs = options.graceMs ?? 300;
  const waitTimeoutMs = options.waitTimeoutMs ?? 4_000;
  const force = options.force === true;

  if (platform === 'win32') {
    const runTaskkill = options.execTaskkill ?? defaultExecTaskkill;
    if (!isPidAlive(pid)) {
      // 即使父进程已先退出，也补打一次 /T /F 以防残留子进程树。
      await runTaskkill(['/PID', String(pid), '/T', '/F']);
      return { pid, exited: true, method: 'already-dead' };
    }

    if (!force && graceMs > 0) {
      await runTaskkill(['/PID', String(pid), '/T']);
      if (await waitUntilPidDead(pid, graceMs)) {
        // 再补一次 /T /F 确保孙进程不残留。
        await runTaskkill(['/PID', String(pid), '/T', '/F']);
        return { pid, exited: true, method: 'taskkill' };
      }
    }

    await runTaskkill(['/PID', String(pid), '/T', '/F']);
    const exited = await waitUntilPidDead(pid, waitTimeoutMs);
    return { pid, exited, method: 'taskkill' };
  }

  if (!isPidAlive(pid)) {
    return { pid, exited: true, method: 'already-dead' };
  }

  let usedGroup = true;
  if (!force && graceMs > 0) {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      usedGroup = false;
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        return { pid, exited: true, method: 'already-dead' };
      }
    }
    if (await waitUntilPidDead(pid, graceMs)) {
      return { pid, exited: true, method: usedGroup ? 'posix-group' : 'posix-pid' };
    }
  }

  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    usedGroup = false;
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // 进程已退出
    }
  }
  const exited = await waitUntilPidDead(pid, waitTimeoutMs);
  return { pid, exited, method: usedGroup ? 'posix-group' : 'posix-pid' };
}

/** 同步强杀进程树（仅用于进程 `exit` 兜底清理）。 */
export function killProcessTreeSync(pid: number, platform: NodeJS.Platform = process.platform): void {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  if (platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 4_000,
      });
    } catch {
      // 忽略退出期清理异常
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // 忽略
    }
  }
}

/** 追踪活跃子进程 PID，在服务端意外退出时同步清理全部进程树。 */
export class ProcessTreeTracker {
  private readonly pids = new Set<number>();
  private readonly onProcessExit: () => void;
  private disposed = false;

  constructor() {
    this.onProcessExit = () => {
      for (const pid of this.pids) {
        killProcessTreeSync(pid);
      }
      this.pids.clear();
    };
    process.once('exit', this.onProcessExit);
  }

  track(pid: number | null | undefined): void {
    if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
      this.pids.add(pid);
    }
  }

  untrack(pid: number | null | undefined): void {
    if (typeof pid === 'number') {
      this.pids.delete(pid);
    }
  }

  trackedPids(): number[] {
    return [...this.pids];
  }

  async killAll(): Promise<void> {
    const targets = [...this.pids];
    this.pids.clear();
    await Promise.allSettled(targets.map((pid) => killProcessTreeByPid(pid, { force: true })));
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    process.removeListener('exit', this.onProcessExit);
    this.pids.clear();
  }
}
