/**
 * CLI 能力探测：解析可执行文件后运行 `--version`，5s 硬超时，永不抛错。
 *
 * 全部走异步 execFile：probe 期间不阻塞事件循环（5s 超时也不会挂住其它 API）。
 * 只返回结构化状态，不打印/记录 env 等敏感内容。
 */

import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { buildSpawnSpec, resolveBinPath } from './gemini.ts';

export type DetectStatus = 'connected' | 'missing' | 'unauthenticated' | 'error';

export interface DetectResult {
  status: DetectStatus;
  /** 解析到的可执行文件路径（missing 时为 null）。 */
  path: string | null;
  version: string | null;
  detail: string;
  durationMs: number;
}

export interface DetectRunOutcome {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export interface DetectOptions {
  command: string;
  args?: string[];
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** 测试注入：解析路径。 */
  resolveImpl?: (command: string) => string | null | Promise<string | null>;
  /** 测试注入：执行 --version。 */
  runImpl?: (
    command: string,
    args: string[],
    timeoutMs: number,
  ) => DetectRunOutcome | Promise<DetectRunOutcome>;
}

export const DETECT_TIMEOUT_MS = 5_000;

const DEFAULT_VERSION_ARGS = ['--version'];

/** Claude prints its version even when no usable identity is configured. */
export async function detectClaudeCli(options: DetectOptions): Promise<DetectResult> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const resolve = options.resolveImpl ?? ((command: string) => resolveClaudeExecutable(command, env, platform));
  const run = options.runImpl ?? ((command, args, timeoutMs) => runAsync(command, args, timeoutMs, env));
  const started = Date.now();
  const installed = await detectCli({ ...options, args: DEFAULT_VERSION_ARGS, resolveImpl: resolve, runImpl: run });
  if (installed.status !== 'connected' || !installed.path) return installed;
  let loggedIn: unknown;
  try {
    const result = await run(installed.path, ['auth', 'status'], options.timeoutMs ?? DETECT_TIMEOUT_MS);
    if (!result.error && (result.status === 0 || result.status === 1)) {
      loggedIn = (JSON.parse(result.stdout) as { loggedIn?: unknown }).loggedIn;
    }
  } catch {
    // Auth output can contain account metadata. Report only the normalized result.
  }
  const auth: Pick<DetectResult, 'status' | 'detail'> = loggedIn === true
    ? { status: 'connected', detail: 'Claude Code 已配置身份' }
    : loggedIn === false
      ? { status: 'unauthenticated', detail: 'Claude Code 已安装，等待 Anthropic 登录或授权' }
      : { status: 'error', detail: '无法读取 Claude Code 登录状态，请运行 claude auth status 检查' };
  return { ...installed, ...auth, durationMs: Date.now() - started };
}

/** Windows 上 `.cmd/.bat` 与裸命令需要经 cmd.exe（与 custom-cli 的 launchPlan 语义一致）。 */
export function needsShell(command: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'win32') return false;
  if (/\.(cmd|bat)$/i.test(command)) return true;
  return !/\.[a-z0-9]+$/i.test(command);
}

/** Windows 直接扫描 PATH 以保留 Unicode 路径；POSIX 使用 which。 */
export function resolveExecutable(
  command: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (command.includes('/') || command.includes('\\')) return command;
  if (platform === 'win32') {
    const resolved = resolveBinPath(command);
    return resolved === command ? null : resolved;
  }
  try {
    const stdout = execFileSync('which', [command], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: DETECT_TIMEOUT_MS,
    });
    return stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? null;
  } catch {
    return null;
  }
}

function resolveClaudeExecutable(command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  if (platform !== 'win32' || !/^claude(?:\.exe)?$/i.test(command)) return resolveExecutable(command, platform);
  const fromPath = resolveBinPath(command, env);
  if (fromPath !== command) return fromPath;
  return [
    env['USERPROFILE'] && join(env['USERPROFILE'], '.local', 'bin', 'claude.exe'),
    env['LOCALAPPDATA'] && join(env['LOCALAPPDATA'], 'Microsoft', 'WinGet', 'Links', 'claude.exe'),
    env['APPDATA'] && join(env['APPDATA'], 'npm', 'claude.cmd'),
  ].find((path): path is string => Boolean(path && existsSync(path))) ?? null;
}

export function resolveGrokExecutable(command = 'grok', env = process.env): string | null {
  const onPath = resolveExecutable(command);
  if (onPath || !/^grok(?:\.exe)?$/i.test(command)) return onPath;
  const userDirectory = process.platform === 'win32' ? env['USERPROFILE'] : env['HOME'];
  const home = env['GROK_HOME'] || (userDirectory && join(userDirectory, '.grok'));
  const binary = home && join(home, 'bin', process.platform === 'win32' ? 'grok.exe' : 'grok');
  return binary && existsSync(binary) ? binary : null;
}

/** 登录态/限流等常见错误从 stderr 归类；只做提示。 */
export function classifyStderr(stderr: string): { status: DetectStatus; detail: string } | null {
  const text = stderr.toLowerCase();
  if (
    /not logged in|please log in|login required|authentication|unauthorized|401|invalid api key/.test(
      text,
    )
  ) {
    return { status: 'unauthenticated', detail: 'CLI 已安装但未登录，请先执行登录命令' };
  }
  if (/rate limit|429|too many requests/.test(text)) {
    return { status: 'connected', detail: '已安装，但当前被限流' };
  }
  return null;
}

function runAsync(
  command: string,
  args: string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): Promise<DetectRunOutcome> {
  const spec = buildSpawnSpec(command, args);
  return new Promise((resolve) => {
    execFile(
      spec.command,
      spec.args,
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        env,
        windowsHide: true,
        windowsVerbatimArguments: Boolean(spec.windowsVerbatimArguments),
        maxBuffer: 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const code =
          error && 'code' in error && typeof error.code === 'number'
            ? error.code
            : error
              ? null
              : 0;
        resolve({
          status: code,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
          // A normal nonzero exit still has stderr from the CLI (e.g. login
          // required). Spawn failures and killed processes are transport errors.
          ...(error && (code === null || error.killed || error.signal) ? { error } : {}),
        });
      },
    );
  });
}

/**
 * 探测一个 CLI：
 * - 先解析路径，解析不到 → missing（附安装提示）；
 * - 再跑 `--version`，超时/信号/非 0 → error，stderr 命中登录关键字 → unauthenticated；
 * - 任何异常都归一为 error，绝不抛出（避免拖垮 API）。
 */
export async function detectCli(options: DetectOptions): Promise<DetectResult> {
  const started = Date.now();
  const platform = options.platform ?? process.platform;
  const timeoutMs = options.timeoutMs ?? DETECT_TIMEOUT_MS;
  const resolve =
    options.resolveImpl ?? ((command: string) => resolveExecutable(command, platform));
  const run = options.runImpl ?? ((command, args, timeoutMs) => runAsync(command, args, timeoutMs, options.env));

  try {
    const resolved = await resolve(options.command);
    if (!resolved) {
      return {
        status: 'missing',
        path: null,
        version: null,
        detail: `未找到 ${options.command}，请先安装并确保在 PATH 中`,
        durationMs: Date.now() - started,
      };
    }

    const result = await run(resolved, options.args ?? DEFAULT_VERSION_ARGS, timeoutMs);
    const durationMs = Date.now() - started;

    if (result.error) {
      const message = result.error.message ?? String(result.error);
      const timeout = /timed? ?out|ETIMEDOUT/i.test(message) || result.error.name === 'AbortError';
      return {
        status: 'error',
        path: resolved,
        version: null,
        detail: timeout ? `探测超时（${timeoutMs}ms）` : message,
        durationMs,
      };
    }

    const classified = classifyStderr(result.stderr);
    if (classified) {
      return {
        status: classified.status,
        path: resolved,
        version: null,
        detail: classified.detail,
        durationMs,
      };
    }

    if (result.status !== 0) {
      return {
        status: 'error',
        path: resolved,
        version: null,
        detail:
          (result.stderr || result.stdout).trim().slice(0, 300) ||
          `退出码 ${result.status ?? 'null'}`,
        durationMs,
      };
    }

    const version =
      (result.stdout || result.stderr).trim().split(/\r?\n/)[0]?.slice(0, 120) ?? null;
    return {
      status: 'connected',
      path: resolved,
      version: version || null,
      detail: '可用',
      durationMs,
    };
  } catch (error) {
    return {
      status: 'error',
      path: null,
      version: null,
      detail: error instanceof Error ? error.message : String(error),
      durationMs: Date.now() - started,
    };
  }
}
