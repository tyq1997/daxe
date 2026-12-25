import { spawn, spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

/**
 * 服务端安全工具（M4-7）。
 *
 * - 命令：参数数组 + `shell:false`，用户输入永远作为单个 argv 传入，不参与 shell 解析；
 * - 路径：normalize + realpath（存在时）后做目录边界校验，拒绝 `..` 逃逸与绝对路径越界；
 * - Web：CSP/X-Frame-Options 等响应头、Origin/Sec-Fetch-Site 校验（CSRF）；
 * - 日志：密钥/token 脱敏。
 */

export class SecurityError extends Error {
  readonly code:
    | 'UNSAFE_COMMAND'
    | 'UNSAFE_ARGUMENT'
    | 'PATH_ESCAPE'
    | 'INVALID_PATH'
    | 'ORIGIN_REJECTED';

  constructor(code: SecurityError['code'], message: string) {
    super(message);
    this.name = 'SecurityError';
    this.code = code;
  }
}

/** argv 中不允许出现的控制字符（NUL/换行会破坏 argv 语义）。 */
const CONTROL_CHARS = /[\0\r\n]/;

/**
 * 校验一条命令 + 参数，返回可直接交给 `spawn` 的规格（`shell:false`）。
 *
 * 注意：`;`、`|`、`&&`、`$()` 等**不会被执行**——它们作为普通字符留在 argv 里，
 * 因为不经过 shell。这里只拒绝控制字符与空命令，避免参数被截断/伪造。
 */
export function safeCommandSpec(
  command: string,
  args: readonly string[] = [],
): { command: string; args: string[]; shell: false } {
  const trimmed = command.trim();
  if (!trimmed) throw new SecurityError('UNSAFE_COMMAND', '命令不能为空');
  if (CONTROL_CHARS.test(trimmed)) throw new SecurityError('UNSAFE_COMMAND', '命令包含控制字符');
  for (const arg of args) {
    if (typeof arg !== 'string') throw new SecurityError('UNSAFE_ARGUMENT', '参数必须是字符串');
    if (CONTROL_CHARS.test(arg)) throw new SecurityError('UNSAFE_ARGUMENT', '参数包含 NUL/换行');
  }
  return { command: trimmed, args: [...args], shell: false };
}

/** 同步执行（白名单工具用）；不经过 shell，返回 stdout/status。 */
export function runSafe(
  command: string,
  args: readonly string[] = [],
  options: { cwd?: string; timeoutMs?: number; stdio?: 'pipe' | 'ignore' } = {},
): { status: number | null; stdout: string; stderr: string } {
  const spec = safeCommandSpec(command, args);
  const result = spawnSync(spec.command, spec.args, {
    cwd: options.cwd,
    timeout: options.timeoutMs ?? 10_000,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    stdio: options.stdio ?? 'pipe',
  });
  // 受限沙箱禁止管道时重试 stdio:ignore（子进程仍真实执行，只是不收集输出）。
  if (result.error && (result.error as NodeJS.ErrnoException).code === 'EPERM' && (options.stdio ?? 'pipe') === 'pipe') {
    const retry = spawnSync(spec.command, spec.args, {
      cwd: options.cwd,
      timeout: options.timeoutMs ?? 10_000,
      shell: false,
      windowsHide: true,
      stdio: 'ignore',
    });
    return { status: retry.status, stdout: '', stderr: retry.error?.message ?? '' };
  }
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** 异步执行；调用方负责处理退出/超时。 */
export function spawnSafe(
  command: string,
  args: readonly string[] = [],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
) {
  const spec = safeCommandSpec(command, args);
  return spawn(spec.command, spec.args, {
    cwd: options.cwd,
    env: options.env,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

/**
 * 路径边界：`candidate` 解析后必须落在 `root` 内。
 *
 * - 相对路径按 root 解析；绝对路径必须已在 root 内；
 * - 存在时用 realpath 解析符号链接，防止软链逃逸；
 * - 返回规范化后的绝对路径。
 */
export function resolveWithinRoot(root: string, candidate: string): string {
  if (typeof candidate !== 'string' || !candidate.trim()) {
    throw new SecurityError('INVALID_PATH', '路径不能为空');
  }
  if (CONTROL_CHARS.test(candidate)) throw new SecurityError('INVALID_PATH', '路径包含控制字符');

  const absoluteRoot = resolve(root);
  const target = isAbsolute(candidate) ? resolve(candidate) : resolve(absoluteRoot, candidate);

  let realRoot = absoluteRoot;
  let realTarget = target;
  try {
    realRoot = realpathSync(absoluteRoot);
  } catch {
    /* root 不存在时按字面路径校验 */
  }
  try {
    realTarget = realpathSync(target);
  } catch {
    /* 目标不存在（新建文件）时校验其父目录 */
    const parent = resolve(target, '..');
    try {
      const realParent = realpathSync(parent);
      realTarget = resolve(realParent, target.slice(parent.length + 1));
    } catch {
      realTarget = target;
    }
  }

  const rel = relative(realRoot, realTarget);
  if (rel === '' ) return realTarget;
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new SecurityError('PATH_ESCAPE', `路径越界：${candidate} 不在 ${absoluteRoot} 内`);
  }
  return realTarget;
}

/** 路径是否在根内（不抛错的布尔版本）。 */
export function isWithinRoot(root: string, candidate: string): boolean {
  try {
    resolveWithinRoot(root, candidate);
    return true;
  } catch {
    return false;
  }
}

export interface RequestOriginInput {
  origin?: string | null;
  host?: string | null;
  secFetchSite?: string | null;
  method?: string;
}

/**
 * CSRF 防护：写请求校验 Origin/Sec-Fetch-Site。
 *
 * - `Sec-Fetch-Site: cross-site` → 拒绝；
 * - 有 Origin 时必须与 Host 同源（或命中 allowedOrigins）；
 * - GET/HEAD/OPTIONS 不校验（与全局鉴权口径一致：写操作另有 token）。
 */
export function verifyRequestOrigin(input: RequestOriginInput, allowedOrigins: string[] = []): boolean {
  const method = (input.method ?? 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  if ((input.secFetchSite ?? '').toLowerCase() === 'cross-site') return false;

  const origin = input.origin?.trim();
  if (!origin) return true; // 非浏览器客户端（curl/SDK）没有 Origin；由 token 负责鉴权
  if (allowedOrigins.includes(origin)) return true;

  try {
    const parsed = new URL(origin);
    const host = (input.host ?? '').trim().toLowerCase();
    return host.length > 0 && parsed.host.toLowerCase() === host;
  } catch {
    return false;
  }
}

/** 安全响应头：禁止 iframe 嵌入、限制脚本/连接来源。 */
export function securityHeaders(options: { apiOrigin?: string; reportOnly?: boolean } = {}): Record<string, string> {
  const connect = options.apiOrigin ? `'self' ${options.apiOrigin}` : `'self'`;
  const csp = [
    "default-src 'self'",
    // importmap 必须是内联脚本；用固定 hash 放行（改动 apps/web/index.html 的 importmap 后需更新）。
    "script-src 'self' https://esm.sh 'sha256-4T/G4jjZoUVFgT74NPL5quvkpP53avPWt9U8E3maYv8='",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "media-src 'self' blob: https:",
    "frame-src 'self' http://127.0.0.1:* http://localhost:*",
    `connect-src ${connect}`,
    "font-src 'self' data:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
  return {
    [options.reportOnly ? 'content-security-policy-report-only' : 'content-security-policy']: csp,
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  };
}

/** 日志脱敏：常见密钥/token/Authorization 一律打码。 */
export function redactSecrets(text: string): string {
  return text
    .replace(/(sk-[A-Za-z0-9_-]{8,})/g, (match) => `${match.slice(0, 3)}…${match.slice(-4)}`)
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***')
    .replace(/((?:api[_-]?key|token|secret|password)\s*["']?\s*[:=]\s*["']?)[^\s"',;}]+/gi, '$1***')
    .replace(/(x-daex-token\s*[:=]\s*)[^\s"',;}]+/gi, '$1***');
}

