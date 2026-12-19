/**
 * 深链解析与单实例路由：`daex://issue/DCL-1` → `#/issue/DCL-1`。
 *
 * 纯函数，便于单测；Electron 的 app.setAsDefaultProtocolClient 在 main.ts 里调用。
 */

export type DeepLinkRoute =
  | { kind: 'issue'; identifier: string; hash: string }
  | { kind: 'settings'; section: string; hash: string }
  | { kind: 'unknown'; hash: null };

export const PROTOCOL = 'daex';

/** 解析 daex://... 链接；非 daex 协议或空路径返回 unknown。 */
export function parseDeepLink(input: string): DeepLinkRoute {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return { kind: 'unknown', hash: null };
  }
  if (url.protocol !== `${PROTOCOL}:`) return { kind: 'unknown', hash: null };
  // daex://issue/DCL-1 → host=issue, pathname=/DCL-1；也兼容 daex:///issue/DCL-1
  const host = url.host.toLowerCase();
  const segments = url.pathname
    .split('/')
    .filter(Boolean)
    .map((part) => decodeURIComponent(part));
  const kind = host || segments.shift()?.toLowerCase() || '';
  if (kind === 'issue') {
    const identifier = segments[0]?.trim();
    if (!identifier) return { kind: 'unknown', hash: null };
    return { kind: 'issue', identifier, hash: `#/issue/${encodeURIComponent(identifier)}` };
  }
  if (kind === 'settings') {
    const section = segments[0]?.trim() || 'providers';
    return { kind: 'settings', section, hash: `#/settings/${encodeURIComponent(section)}` };
  }
  return { kind: 'unknown', hash: null };
}

/** 从 argv 里找第一个 daex:// 参数（Windows 下深链是命令行参数）。 */
export function findDeepLinkArg(argv: readonly string[]): string | null {
  return argv.find((arg) => arg.toLowerCase().startsWith(`${PROTOCOL}://`)) ?? null;
}

/**
 * 单实例决策：已有实例时把深链交给它并聚焦，不再开第二个窗口。
 * `lockAcquired=true` 表示当前进程拿到锁（应正常启动）。
 */
export function shouldStartNewInstance(lockAcquired: boolean): boolean {
  return lockAcquired;
}

/** 第二个实例退出前要转发的深链（没有则 null）。 */
export function deepLinkToForward(lockAcquired: boolean, argv: readonly string[]): string | null {
  if (lockAcquired) return null;
  return findDeepLinkArg(argv);
}

/** 当前窗口的 URL 加上 hash（保留 origin/路径）。 */
export function buildHashUrl(hash: string, current = 'http://127.0.0.1/'): string {
  const url = new URL(current);
  url.hash = hash;
  return url.toString();
}
