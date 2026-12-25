import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import type { RunEventInput } from '@daex/protocol';
import { killProcessTree } from './supervisor.ts';
import type {
  AgentAdapter,
  AgentCapabilities,
  AgentRunInput,
  AgentRunResult,
} from './types.ts';

/**
 * Gemini CLI 无头适配器。
 *
 * 约定：`gemini -p <prompt> --output-format json [--model M] [--approval-mode A]
 *        [--include-directories d1,d2]`
 * 可用 `DAEX_GEMINI_BIN` 覆盖可执行文件。
 *
 * Windows 注意：npm 全局装的是 `gemini.cmd` shim，直接 spawn("gemini") 会 EINVAL；
 * 这里按 PATH+PATHEXT 解析真实路径，再用 `cmd.exe /d /s /c` + 逐参数引号启动
 * （不用 shell:true，避免把 prompt 拼进未转义的命令行造成注入）。
 */

export type GeminiApprovalMode = 'default' | 'auto_edit' | 'yolo';

export interface GeminiOptions {
  bin?: string;
  model?: string;
  approvalMode?: GeminiApprovalMode;
  includeDirectories?: string[];
  /** 额外参数，追加在最前（如 `--sandbox`）。 */
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** 默认 true：prompt 写入 stdin，避免 Windows cmd.exe 命令行注入。 */
  promptViaStdin?: boolean;
  spawnImpl?: typeof spawn;
}

const DEFAULT_TIMEOUT_MS = 10 * 60_000;

export function resolveGeminiBin(options: GeminiOptions = {}): string {
  return options.bin?.trim() || process.env['DAEX_GEMINI_BIN']?.trim() || 'gemini';
}

function pathExts(env: NodeJS.ProcessEnv): string[] {
  const raw = env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD';
  return raw
    .split(';')
    .map((ext) => ext.trim())
    .filter(Boolean);
}

/**
 * 把 `gemini` / `gemini.cmd` 之类解析成真实路径（Windows 按 PATH + PATHEXT 扫描，不启动子进程）。
 * 非 Windows 或已是绝对路径时原样返回。
 */
export function resolveBinPath(bin: string, env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform !== 'win32') return bin;
  if (isAbsolute(bin) || /[\\/]/.test(bin)) return bin;

  const hasExt = /\.[a-z0-9]+$/i.test(bin);
  const exts = hasExt ? [''] : pathExts(env);
  const searchPath = env['PATH'] ?? Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
  for (const dir of searchPath.split(delimiter)) {
    if (!dir.trim()) continue;
    for (const ext of exts) {
      const candidate = join(dir.trim().replace(/^"|"$/g, ''), bin + ext);
      if (existsSync(candidate)) return candidate;
    }
  }
  if (/^agy(?:\.exe)?$/i.test(bin) && env['LOCALAPPDATA']) {
    const installed = join(env['LOCALAPPDATA'], 'agy', 'bin', 'agy.exe');
    if (existsSync(installed)) return installed;
  }
  return bin;
}

/** 是否批处理脚本（决定走 cmd.exe）；POSIX 上不启用。 */
export function isBatchScript(path: string): boolean {
  return process.platform === 'win32' && /\.(cmd|bat)$/i.test(path.trim());
}

/**
 * 单个参数按 cmd 规则加引号：整段双引号包裹后，`&`、`|`、`<`、`>` 等不再被解释；
 * 内部 `"` 转义为 `\"`，`%` 转义为 `%%`（避免变量展开）。
 */
export class UnsafeGeminiArgError extends Error {
  readonly value: string;

  constructor(value: string) {
    super(`参数包含无法在 cmd.exe 中安全转义的字符（" % ^ 换行）：${value}`);
    this.name = 'UnsafeGeminiArgError';
    this.value = value;
  }
}

/**
 * cmd.exe 没有可靠的反斜杠转义：引号/百分号/脱字符/换行一律拒绝，
 * 其余参数整体加双引号（空格与 & | < > 在引号内均为字面量）。
 * 用户 prompt 不走这里——见 [GeminiOptions.promptViaStdin]。
 */
export function quoteCmdArg(value: string): string {
  if (/["%^\r\n]/.test(value)) throw new UnsafeGeminiArgError(value);
  return `"${value}"`;
}

export interface SpawnSpec {
  command: string;
  args: string[];
  /** 始终 false：批处理脚本用 cmd.exe 包一层，不用 Node 的 shell 模式。 */
  shell: false;
  /** 仅通过 cmd.exe /d /s /c 启动时为 true；直接启动 .exe 或解包后的 node 脚本时为 false。 */
  windowsVerbatimArguments?: boolean;
}

/**
 * 解包 Windows 上 npm / pnpm 生成的标准 Node `.cmd` shim（如 `codex.cmd`）：
 * 绕过 `cmd.exe` 8,191 字符的命令行硬上限（直接 `node <entry.js>` 支持 Win32 32,767 字符），
 * 同时避免不必要的 cmd.exe 子进程与转义限制；非标准批处理或不存在的测试路径回退 `cmd.exe`。
 */
function unwrapNpmCmdShim(bin: string): { command: string; entryScript: string } | null {
  try {
    if (!existsSync(bin)) return null;
    const raw = readFileSync(bin, 'utf8');
    if (raw.length > 8192) return null;
    const match =
      /"%_prog%"\s+"%(?:~?dp0)%[\\/]+([^"%\r\n]+\.(?:js|mjs|cjs))"\s+%\*/i.exec(raw) ??
      /\bnode(?:\.exe)?"?\s+"%(?:~?dp0)%[\\/]+([^"%\r\n]+\.(?:js|mjs|cjs))"\s+%\*/i.exec(raw);
    if (!match?.[1]) return null;
    const dir = dirname(bin);
    const entryScript = join(dir, match[1]);
    if (!existsSync(entryScript)) return null;
    const siblingNode = join(dir, 'node.exe');
    return {
      command: existsSync(siblingNode) ? siblingNode : 'node',
      entryScript,
    };
  } catch {
    return null;
  }
}

/**
 * 构造启动命令：优先解包 npm/pnpm 的 Node `.cmd` shim 直接启动（突破 cmd.exe 8191 字符限制），
 * 其余批处理走 `cmd.exe /d /s /c "..."`，非批处理直接执行。
 * 所有走 cmd.exe 的参数都经过 [quoteCmdArg]，prompt 里的 `&`/`|` 不会被当成命令分隔符。
 */
export function buildSpawnSpec(bin: string, args: string[]): SpawnSpec {
  if (!isBatchScript(bin)) {
    return { command: bin, args, shell: false, windowsVerbatimArguments: false };
  }
  const unwrapped = unwrapNpmCmdShim(bin);
  if (unwrapped) {
    return {
      command: unwrapped.command,
      args: [unwrapped.entryScript, ...args],
      shell: false,
      windowsVerbatimArguments: false,
    };
  }
  const inner = [quoteCmdArg(bin), ...args.map(quoteCmdArg)].join(' ');
  const comSpec = process.env['ComSpec'] ?? 'cmd.exe';
  return {
    command: comSpec,
    args: ['/d', '/s', '/c', `"${inner}"`],
    shell: false,
    windowsVerbatimArguments: true,
  };
}

/** 组装 CLI 参数；单测直接断言，避免把参数散落在 spawn 里。 */
export function buildGeminiArgs(prompt: string, options: GeminiOptions = {}): string[] {
  const args: string[] = [...(options.args ?? []), '--output-format', 'json'];
  // 默认 prompt 走 stdin：Windows 上 .cmd 必须经 cmd.exe，argv 里放用户文本无法安全转义。
  if (options.promptViaStdin === false) {
    if (/["%^\r\n&|<>]/.test(prompt)) throw new UnsafeGeminiArgError(prompt);
    args.push('-p', prompt);
  }
  if (options.model?.trim()) args.push('--model', options.model.trim());
  if (options.approvalMode) args.push('--approval-mode', options.approvalMode);
  const dirs = (options.includeDirectories ?? []).map((dir) => dir.trim()).filter(Boolean);
  if (dirs.length > 0) args.push('--include-directories', dirs.join(','));
  return args;
}

interface GeminiStats {
  models?: Record<string, { tokens?: { input?: number; output?: number; total?: number } }>;
  tokens?: { input?: number; output?: number; total?: number };
  tools?: { totalCalls?: number; byName?: Record<string, number> };
  toolCalls?: Array<{ name?: string; arguments?: unknown; result?: unknown; error?: string }>;
}

export interface GeminiPayload {
  response?: string;
  stats?: GeminiStats;
  error?: { message?: string; code?: string } | string;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function usageFrom(stats: GeminiStats | undefined): RunEventInput | null {
  if (!stats) return null;
  const direct = stats.tokens;
  let input = num(direct?.input);
  let output = num(direct?.output);

  if (input === undefined && output === undefined && stats.models) {
    for (const model of Object.values(stats.models)) {
      const tokens = model?.tokens;
      input = (input ?? 0) + (num(tokens?.input) ?? 0);
      output = (output ?? 0) + (num(tokens?.output) ?? 0);
    }
  }
  if (input === undefined && output === undefined) return null;
  return {
    type: 'usage',
    payload: {
      ...(input === undefined ? {} : { inputTokens: input }),
      ...(output === undefined ? {} : { outputTokens: output }),
    },
  };
}

/**
 * 解析 `--output-format json` 的输出。
 *
 * - 标准 JSON：response → text；stats → usage；toolCalls → tool_call/tool_result
 * - 非 JSON（旧版本/报错文本）：整段作为 text，交给上层按退出码归一为错误
 */
export function parseGeminiOutput(raw: string): RunEventInput[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];

  let payload: GeminiPayload;
  try {
    payload = JSON.parse(trimmed) as GeminiPayload;
  } catch {
    return [{ type: 'text', payload: { text: trimmed } }];
  }

  const events: RunEventInput[] = [];

  if (payload.error) {
    const error = typeof payload.error === 'string' ? { message: payload.error } : payload.error;
    events.push({
      type: 'error',
      payload: {
        code: error.code ?? 'GEMINI_ERROR',
        message: error.message ?? 'Gemini CLI 返回错误',
      },
    });
  }

  if (typeof payload.response === 'string' && payload.response.length > 0) {
    events.push({ type: 'text', payload: { text: payload.response } });
  }

  for (const [index, call] of (payload.stats?.toolCalls ?? []).entries()) {
    const callId = `gemini-tool-${index + 1}`;
    events.push({
      type: 'tool_call',
      payload: {
        callId,
        name: call.name ?? 'unknown',
        ...(call.arguments === undefined ? {} : { arguments: call.arguments }),
      },
    });
    events.push({
      type: 'tool_result',
      payload: {
        callId,
        ok: call.error === undefined,
        ...(call.result === undefined ? {} : { result: call.result }),
        ...(call.error === undefined ? {} : { error: call.error }),
      },
    });
  }

  const usage = usageFrom(payload.stats);
  if (usage) events.push(usage);

  return events;
}

/** 输出里是否带业务错误（用于把 exit 0 但 error 的结果归类为失败）。 */
export function hasGeminiError(raw: string): boolean {
  try {
    const payload = JSON.parse(raw.trim()) as GeminiPayload;
    return Boolean(payload.error);
  } catch {
    return false;
  }
}

export interface GeminiProbe {
  available: boolean;
  bin: string;
  version?: string;
  /** 已安装但无法确认已认证时为 `unknown`；完全没有配置线索时为 `not_logged_in`。 */
  login?: 'ok' | 'not_logged_in' | 'unknown';
  errorCode?: 'GEMINI_NOT_INSTALLED' | 'GEMINI_PROBE_FAILED';
  message?: string;
}

export class GeminiCliAdapter implements AgentAdapter {
  readonly id = 'gemini';
  readonly name = 'Gemini CLI';

  private readonly options: GeminiOptions;
  private readonly children = new Map<string, ReturnType<typeof spawn>>();
  private readonly cancellers = new Map<string, () => void>();

  constructor(options: GeminiOptions = {}) {
    this.options = options;
  }

  capabilities(): AgentCapabilities {
    return { streaming: false, toolCalls: true, resumable: false };
  }

  async detect(): Promise<boolean> {
    return (await this.probe()).available;
  }

  async probe(): Promise<GeminiProbe> {
    const bin = resolveBinPath(resolveGeminiBin(this.options), {
      ...process.env,
      ...this.options.env,
    });
    const spec = buildSpawnSpec(bin, ['--version']);
    const first = spawnSync(spec.command, spec.args, {
      cwd: this.options.cwd,
      env: { ...process.env, ...this.options.env },
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: true,
    });

    let error = first.error as (Error & { code?: string }) | undefined;
    let status: number | null = first.status;
    let stdout = first.stdout ?? '';

    // 受限沙箱禁止管道（EPERM）：改用 stdio:ignore 再试一次，区分“未安装(ENOENT)”与“被拦截”。
    if (error && error.code === 'EPERM') {
      const fallback = spawnSync(spec.command, spec.args, {
        cwd: this.options.cwd,
        env: { ...process.env, ...this.options.env },
        stdio: 'ignore',
        timeout: 5_000,
        windowsHide: true,
      });
      error = fallback.error as (Error & { code?: string }) | undefined;
      status = fallback.status;
      stdout = '';
    }

    if (error) {
      const notInstalled = error.code === 'ENOENT' || error.code === 'EINVAL';
      return {
        available: false,
        bin,
        errorCode: notInstalled ? 'GEMINI_NOT_INSTALLED' : 'GEMINI_PROBE_FAILED',
        message: notInstalled
          ? '未安装 gemini CLI：请先 `npm i -g @google/gemini-cli`（或设置 DAEX_GEMINI_BIN）'
          : `gemini --version 失败：${error.message}`,
      };
    }
    if (status !== 0) {
      return {
        available: false,
        bin,
        errorCode: 'GEMINI_PROBE_FAILED',
        message: `gemini --version 退出码 ${status ?? 'null'}`,
      };
    }

    const version = stdout.trim().split(/\r?\n/).at(-1) ?? '';
    return { available: true, bin, version, login: this.loginState() };
  }

  /**
   * 登录判断：
   * - `GEMINI_API_KEY` 存在 → ok
   * - 仅 `~/.gemini/` 目录存在 → unknown（目录存在不等于已认证）
   * - 都没有 → not_logged_in
   */
  loginState(): 'ok' | 'not_logged_in' | 'unknown' {
    if (this.options.env?.['GEMINI_API_KEY'] ?? process.env['GEMINI_API_KEY']) return 'ok';
    if (existsSync(join(homedir(), '.gemini'))) return 'unknown';
    return 'not_logged_in';
  }

  start(input: AgentRunInput): Promise<AgentRunResult> {
    return this.spawnRun(input);
  }

  /** Gemini CLI 无稳定 resume 语义：明确拒绝，由 supervisor 记录。 */
  resume(): Promise<AgentRunResult> {
    return Promise.reject(new Error('Gemini CLI 适配器不支持 resume'));
  }

  async cancel(runId: string): Promise<void> {
    const abort = this.cancellers.get(runId);
    if (abort) {
      abort();
      return;
    }
    const child = this.children.get(runId);
    if (child) killProcessTree(child);
  }

  pid(runId: string): number | undefined {
    return this.children.get(runId)?.pid;
  }

  private spawnRun(input: AgentRunInput): Promise<AgentRunResult> {
    const env = { ...process.env, ...this.options.env };
    const bin = resolveBinPath(resolveGeminiBin(this.options), env);
    const spec = buildSpawnSpec(bin, buildGeminiArgs(input.prompt, this.options));
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const spawnImpl = this.options.spawnImpl ?? spawn;

    return new Promise<AgentRunResult>((resolve, reject) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawnImpl(spec.command, spec.args, {
          cwd: this.options.cwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          windowsHide: true,
        });
      } catch (error) {
        reject(error);
        return;
      }
      this.children.set(input.runId, child);
      // 默认 prompt 走 stdin（Windows 上不进入 cmd.exe 命令行）。
      if ((this.options.promptViaStdin ?? true) && child.stdin) {
        child.stdin.end(input.prompt);
      }

      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = (result: AgentRunResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        input.signal.removeEventListener('abort', onAbort);
        this.children.delete(input.runId);
        this.cancellers.delete(input.runId);
        resolve(result);
      };

      const timeout = setTimeout(() => {
        input.emit({
          type: 'error',
          payload: {
            code: 'GEMINI_TIMEOUT',
            message: `Gemini 超过 ${timeoutMs}ms 未完成`,
            retryable: true,
          },
        });
        killProcessTree(child);
        setTimeout(() => finish({ exitCode: 124, signal: 'SIGKILL' }), 300);
      }, timeoutMs);
      // 不要 unref：超时 settle 依赖该定时器。

      const onAbort = (): void => {
        killProcessTree(child);
        // 杀失败/假进程兜底：取消后必须 settle，否则 start() 永不 resolve。
        setTimeout(() => finish({ exitCode: 130, signal: 'SIGKILL' }), 300);
      };
      this.cancellers.set(input.runId, onAbort);
      input.signal.addEventListener('abort', onAbort, { once: true });

      child.stdout?.on('data', (chunk: Buffer) => {
        input.heartbeat();
        stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        input.heartbeat();
        stderr += chunk.toString('utf8');
      });

      child.once('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        input.signal.removeEventListener('abort', onAbort);
        this.children.delete(input.runId);
        input.emit({
          type: 'error',
          payload: { code: 'GEMINI_SPAWN_FAILED', message: error.message },
        });
        resolve({ exitCode: 1, signal: null });
      });

      child.once('close', (code, signal) => {
        for (const event of parseGeminiOutput(stdout)) input.emit(event);

        const failed = code !== 0 || hasGeminiError(stdout);
        if (failed) {
          const notLoggedIn = /not logged in|GEMINI_API_KEY|please log in|unauthenticated/i.test(
            `${stderr}${stdout}`,
          );
          input.emit({
            type: 'error',
            payload: {
              code: notLoggedIn ? 'GEMINI_NOT_LOGGED_IN' : 'GEMINI_EXIT',
              message: notLoggedIn
                ? 'Gemini CLI 未登录：请先运行 `gemini` 完成 OAuth，或设置 GEMINI_API_KEY'
                : `Gemini 退出码 ${code ?? 'null'}${stderr.trim() ? `：${stderr.trim().slice(0, 300)}` : ''}`,
              ...(notLoggedIn ? {} : { retryable: true }),
            },
          });
        }
        finish({ exitCode: failed ? (code || 1) : 0, signal });
      });
    });
  }
}


