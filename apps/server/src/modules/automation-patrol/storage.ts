import { statfsSync } from 'node:fs';
import { dirname } from 'node:path';

const minimumFreeBytes = 512n * 1024n * 1024n;
export const storageFullSuggestion = '请释放数据库、工作树或验证缓存所在磁盘的空间，再提交恢复说明。原工作树已保留。';

const storageFullPattern =
  /\b(?:ENOSPC|SQLITE_FULL|ERROR_DISK_FULL)\b|no space left on device|database or disk is full|not enough space on the disk|磁盘(?:空间不足|已满)/i;

export function isStorageFull(error: unknown): boolean {
  const detail = error as { code?: unknown; message?: unknown; stderr?: unknown; stdout?: unknown; cause?: NodeJS.ErrnoException } | null;
  // Test reporters echo passing names, assertions and fixture data. Never promote a
  // formatted test report back into an OS failure during recovery.
  if ([detail?.code, detail?.cause?.code].some(value => typeof value === 'string' && storageFullPattern.test(value))) return true;
  const message = typeof error === 'string' ? error : detail?.message;
  if (typeof message === 'string' && /(?:合并结果测试未通过|依赖安装失败)/.test(message)) return false;
  return [message, detail?.stderr, detail?.stdout, detail?.cause?.message]
    .some((value) => typeof value === 'string' && storageFullPattern.test(value));
}

export function verificationStorageFull(error: unknown, paths: string[], read = freeBytes) {
  const failure = error as NodeJS.ErrnoException | null;
  if (isStorageFull({ code: failure?.code, cause: { code: (failure?.cause as NodeJS.ErrnoException)?.code } })) return true;
  if (!isStorageFull(error)) return false;
  return paths.some(path => {
    try { return read(path) < minimumFreeBytes; } catch { return false; }
  });
}

export function legacyTestDiskReport(reason: string) {
  if (!/^pnpm run verify 磁盘空间不足：/.test(reason) ||
      storageFullPattern.test(reason.slice(reason.indexOf('：') + 1))) return false;
  return (/automation-patrol\/stuck\.test\.ts/.test(reason) && /verify FAILED：test/.test(reason)) ||
    (/scripts\/verify\.mjs:\d+/.test(reason) && /code: 'UNKNOWN',\s*syscall: 'spawn'/.test(reason));
}

function freeBytes(path: string): bigint {
  for (let current = path; ; current = dirname(current)) {
    try {
      const stats = statfsSync(current, { bigint: true });
      return stats.bavail * stats.bsize;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(current) === current) throw error;
    }
  }
}

export function patrolStorageIssue(paths: readonly string[], readFreeBytes = freeBytes): string | undefined {
  for (const path of new Set(paths)) {
    let remaining: bigint;
    try { remaining = readFreeBytes(path); }
    catch (error) {
      return `无法检查轮巡磁盘空间：${path}（${(error as NodeJS.ErrnoException).code ?? '未知错误'}）。`;
    }
    if (remaining < minimumFreeBytes) {
      return `磁盘空间不足：${path} 所在磁盘剩余 ${remaining / (1024n * 1024n)} MiB，需要至少 512 MiB。`;
    }
  }
  return undefined;
}
