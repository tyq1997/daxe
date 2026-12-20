import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import type { AgentFaultCode, RunEventInput } from '@daex/protocol';
import {
  ANTIGRAVITY_CLI_BIN,
  agyConversationId,
  type AgyStreamEvent,
  buildAgyStreamArgs,
  buildAgyUserMessageLine,
  buildAgyVersionArgs,
  classifyAgyFailure,
  mapAgyEvent,
  parseAgyJsonl,
  type AgyEffort,
  type AgyMode,
} from '@daex/core';
import type {
  AgentAdapter,
  AgentCapabilities,
  AgentRunInput,
  AgentRunResult,
  ProcessSpec,
} from './types.ts';
import { planLaunch, type CommandResolver } from './codex.ts';
import { resolveBinPath } from './gemini.ts';
import { killProcessTree } from './supervisor.ts';
import type { NativeChatSettings } from './codex-chat.ts';

/**
 * TAN-11035：Google Antigravity（反重力）CLI 适配器。
 *
 * 事实基线（官方 headless 文档）：
 * - prompt 走 stdin 的 `{"event":"user","message":{"content":...}}`，命令行里不出现任务正文；
 * - `--input-format stream-json` 必须配 `--output-format stream-json`，输出 NDJSON；
 * - 一次会话一个进程，stdin 关闭后当轮结束即退出（干净退出码 0）。
 *
 * 与 Codex 适配器的关键差异：
 * - **不**下发 `-p <prompt>`：任务正文永远不进 argv；
 * - 成功与失败都可能「退出码 0」：`result.status` 才是权威状态（软拒绝、CANCELED 都靠它）；
 * - 会话续接靠 `--conversation <id>`，因此按 runId 缓存 conversation_id。
 */

export interface AntigravityAdapterOptions {
  onProcess?: (child: ChildProcess) => void;
  onConversationId?: (id: string) => void;
  /** 可执行文件名或绝对路径，默认 agy（Windows 为 %LOCALAPPDATA%\agy\bin\agy.exe）。 */
  binary?: string;
  conversationId?: string;
  cwd?: string;
  mode?: AgyMode;
  model?: string;
  effort?: AgyEffort;
  sandbox?: boolean;
  skipPermissions?: boolean;
  /** `--print-timeout`（秒）；0/缺省表示不限。 */
  timeoutSeconds?: number;
  addDirs?: string[];
  jsonSchema?: string;
  extraArgs?: string[];
  env?: NodeJS.ProcessEnv;
  /** 测试注入：spawn 实现。 */
  spawnImpl?: (spec: ProcessSpec, options: Record<string, unknown>) => ChildProcess;
  /** 测试注入：探测实现（`agy --version`）。 */
  detectImpl?: () => { ok: boolean; version?: string; detail?: string };
  /** 测试注入：杀进程树实现。 */
  killImpl?: (child: ChildProcess) => void;
  /** 测试注入：命令解析（Windows .cmd shim）。 */
  resolveCommand?: CommandResolver;
}

export interface AntigravityDetection {
  ok: boolean;
  version?: string;
  detail?: string;
}

export class AntigravityAdapter implements AgentAdapter {
  readonly id = 'antigravity';
  readonly name = 'Google Antigravity CLI (agy)';

  private readonly options: AntigravityAdapterOptions;
  private readonly children = new Map<string, ChildProcess>();
  private readonly conversations = new Map<string, string>();
  private readonly buffers = new Map<string, string>();
  private readonly output = new Map<string, { stdout: string; stderr: string; sawText: boolean }>();
  private detection: AntigravityDetection | null = null;

  constructor(options: AntigravityAdapterOptions = {}) {
    this.options = options;
  }

  capabilities(): AgentCapabilities {
    // 续接靠 --conversation（官方 headless 文档 §5），因此声明 resumable；
    // supervisor 目前不转发 resume，见 docs/adapters-supervisor.md。
    return { streaming: true, toolCalls: true, resumable: true };
  }

  /** 构建 spawn 参数（测试可直接断言）。prompt 不在这里出现。 */
  buildSpec(): ProcessSpec {
    const args = buildAgyStreamArgs({
      ...(this.options.mode ? { mode: this.options.mode } : {}),
      ...(this.options.model ? { model: this.options.model } : {}),
      ...(this.options.effort ? { effort: this.options.effort } : {}),
      ...(this.options.sandbox ? { sandbox: true } : {}),
      ...(this.options.skipPermissions ? { skipPermissions: true } : {}),
      ...(this.options.timeoutSeconds ? { timeoutSeconds: this.options.timeoutSeconds } : {}),
      ...(this.options.addDirs?.length ? { addDirs: this.options.addDirs } : {}),
      ...(this.options.jsonSchema ? { jsonSchema: this.options.jsonSchema } : {}),
      ...(this.options.extraArgs?.length ? { extraArgs: this.options.extraArgs } : {}),
    });
    return {
      command: this.options.binary ?? ANTIGRAVITY_CLI_BIN,
      args,
      ...(this.options.cwd ? { cwd: this.options.cwd } : {}),
      ...(this.options.env ? { env: this.options.env } : {}),
    };
  }

  detect(): Promise<boolean> {
    return Promise.resolve(this.detectDetailed().ok);
  }

  /** `agy --version`：不触发模型调用，只看二进制是否可用。 */
  detectDetailed(): AntigravityDetection {
    if (this.detection) return this.detection;
    if (this.options.detectImpl) {
      this.detection = this.options.detectImpl();
      return this.detection;
    }
    const binary = this.options.binary ?? ANTIGRAVITY_CLI_BIN;
    const plan = planLaunch(binary, buildAgyVersionArgs(), this.options.resolveCommand ?? resolveBinPath);
    const result = spawnSync(plan.command, plan.args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 8_000,
    });
    const stdout = (result.stdout ?? '').trim();
    const stderr = (result.stderr ?? '').trim();
    if (result.error || result.status !== 0) {
      this.detection = {
        ok: false,
        detail: result.error?.message ?? stderr ?? `exit ${result.status}`,
      };
      return this.detection;
    }
    this.detection = { ok: true, version: stdout.split('\n')[0]?.trim() ?? '' };
    return this.detection;
  }

  /** 最近一次见过的 conversation_id（供档案页/续接使用）。 */
  conversationId(runId: string): string | undefined {
    return this.conversations.get(runId);
  }

  async models(): Promise<NativeChatSettings> {
    const plan = planLaunch(this.options.binary ?? ANTIGRAVITY_CLI_BIN, ['models'], this.options.resolveCommand ?? resolveBinPath);
    // `agy models` 每次都要联网拉取；实测本机 12–48 秒（有并发任务时更慢），
    // 原来写死 12 秒会让轮巡间歇性报 “Command failed: agy.exe models”，把可用线路误判成故障。
    const { stdout } = await promisify(execFile)(plan.command, plan.args, {
      cwd: this.options.cwd, env: { ...process.env, ...this.options.env }, windowsHide: true, timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const models = stdout.split(/\r?\n/).flatMap(line => {
      const [id, label] = line.split('\t').map(part => part.trim());
      return id && label ? [{ id, label, efforts: [] }] : [];
    });
    if (!models.length) throw new Error('Antigravity CLI 未返回模型列表，请检查本机登录状态。');
    return { models, defaultModel: this.options.model };
  }

  start(input: AgentRunInput): Promise<AgentRunResult> {
    return this.launch(input, {});
  }

  /** 续接：用缓存到的 conversation_id 起新进程（官方 headless 每次恢复都新起进程）。 */
  resume(runId: string, _lastEventId: number, input: AgentRunInput): Promise<AgentRunResult> {
    const conversationId = this.options.conversationId ?? this.conversations.get(runId);
    if (!conversationId) {
      return Promise.reject(new Error('agy 适配器缺少 conversation_id，无法续接；请重新发起 run'));
    }
    return this.launch(input, { conversationId });
  }

  private launch(
    input: AgentRunInput,
    overrides: { conversationId?: string },
  ): Promise<AgentRunResult> {
    input.signal.throwIfAborted();
    const spec = this.buildSpec();
    const args = [...(spec.args ?? [])];
    if (overrides.conversationId) args.push('--conversation', overrides.conversationId);
    const plan = planLaunch(spec.command, args, this.options.resolveCommand ?? resolveBinPath);
    const spawnOptions = {
      cwd: spec.cwd,
      env: { ...process.env, ...spec.env },
      stdio: ['pipe', 'pipe', 'pipe'] as Array<'pipe'>,
      detached: process.platform !== 'win32',
      windowsHide: true,
    };
    const child = this.options.spawnImpl
      ? this.options.spawnImpl({ ...spec, args }, spawnOptions)
      : spawn(plan.command, plan.args, spawnOptions);

    this.options.onProcess?.(child);
    // 任务正文只经 stdin：一条 user 消息 + 关闭 stdin（当轮结束即可优雅退出）。
    // 子进程可能提前退出（EPIPE）：吞掉 stdin 错误，结论由 exit/result 决定。
    child.stdin?.on('error', () => undefined);
    child.stdin?.write(buildAgyUserMessageLine(input.prompt));
    child.stdin?.end();

    this.children.set(input.runId, child);
    this.buffers.set(input.runId, '');
    this.output.set(input.runId, { stdout: '', stderr: '', sawText: false });

    const kill = this.options.killImpl ?? killProcessTree;
    const onAbort = (): void => {
      kill(child);
    };
    input.signal.addEventListener('abort', onAbort, { once: true });
    const decoder = new StringDecoder('utf8');
    let terminalStatus: string | undefined;
    let terminalFailure:
      | { code: string; message: string; retryable: boolean; faultCode?: AgentFaultCode; resetAt?: string }
      | undefined;

    const handleEvent = (raw: AgyStreamEvent): void => {
      const event = raw as { event?: string; result?: { response?: string; status?: string } };
      const conversationId = agyConversationId(raw);
      if (conversationId && conversationId !== this.conversations.get(input.runId)) {
        this.conversations.set(input.runId, conversationId);
        try { this.options.onConversationId?.(conversationId); }
        catch { /* The terminal receipt is still validated by the caller. */ }
      }
      for (const mapped of mapAgyEvent(raw)) {
        if (mapped.type === 'error') {
          terminalFailure = {
            code: mapped.payload.code,
            message: mapped.payload.message,
            retryable: mapped.payload.retryable ?? false,
            ...(mapped.payload.faultCode ? { faultCode: mapped.payload.faultCode } : {}),
            ...(mapped.payload.resetAt ? { resetAt: mapped.payload.resetAt } : {}),
          };
        }
        if (mapped.type === 'text') {
          const state = this.output.get(input.runId);
          if (state) state.sawText = true;
        }
        input.emit(mapped);
      }
      // 只在「整轮没有任何 text 事件」时补一条文本，避免重复输出。
      if (event.event === 'result') {
        const resultObj = event.result as { response?: string; status?: string; structured_output?: unknown } | undefined;
        terminalStatus = resultObj?.status;
        if (terminalStatus === 'SUCCESS') terminalFailure = undefined;
        const state = this.output.get(input.runId);
        const response = resultObj?.response ?? '';
        const structured = !response.trim() && resultObj?.structured_output !== undefined
          ? (typeof resultObj.structured_output === 'string'
              ? resultObj.structured_output
              : JSON.stringify(resultObj.structured_output))
          : '';
        const fallbackText = response.trim() ? response : structured;
        if (state && !state.sawText && fallbackText.trim()) {
          state.sawText = true;
          input.emit({ type: 'text', payload: { text: fallbackText } });
        }
      }
    };

    child.stdout?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
      const state = this.output.get(input.runId);
      if (state) state.stdout += text;
      input.heartbeat();

      const buffer = (this.buffers.get(input.runId) ?? '') + text;
      const lines = buffer.split('\n');
      this.buffers.set(input.runId, lines.pop() ?? '');
      for (const event of parseAgyJsonl(lines.join('\n')).events) handleEvent(event);
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const state = this.output.get(input.runId);
      if (state) state.stderr += chunk.toString();
      input.heartbeat();
    });

    return new Promise<AgentRunResult>((resolve) => {
      let settled = false;
      const finish = (result: AgentRunResult, error?: Error): void => {
        if (settled) return;
        settled = true;
        input.signal.removeEventListener('abort', onAbort);

        // 进程结束时最后一行可能没有换行：flush 缓冲区，避免丢掉 result 事件。
        const pending = (this.buffers.get(input.runId) ?? '') + decoder.end();
        if (pending.trim()) {
          for (const event of parseAgyJsonl(pending).events) handleEvent(event);
        }

        this.children.delete(input.runId);
        this.buffers.delete(input.runId);
        const state = this.output.get(input.runId) ?? { stdout: '', stderr: '', sawText: false };
        this.output.delete(input.runId);

        if (error) {
          const failure = classifyAgyFailure({ stderr: state.stderr, stdout: state.stdout, error });
          terminalFailure = {
            code: failure.code,
            message: failure.message,
            retryable: failure.retryable,
            ...(failure.faultCode ? { faultCode: failure.faultCode } : {}),
            ...(failure.resetAt ? { resetAt: failure.resetAt } : {}),
          };
          input.emit({
            type: 'error',
            payload: {
              code: failure.code,
              message: failure.message,
              retryable: failure.retryable,
              ...(failure.faultCode ? { faultCode: failure.faultCode } : {}),
              ...(failure.resetAt ? { resetAt: failure.resetAt } : {}),
            },
          });
          input.emit({
            type: 'done',
            payload: {
              status: 'failed',
              exitCode: null,
              ...(failure.faultCode ? { faultCode: failure.faultCode } : {}),
              ...(failure.resetAt ? { resetAt: failure.resetAt } : {}),
            },
          });
          resolve({
            exitCode: null,
            signal: null,
            status: 'failed',
            errorCode: failure.code,
            errorMessage: failure.message,
            ...(failure.faultCode ? { faultCode: failure.faultCode } : {}),
            ...(failure.resetAt ? { resetAt: failure.resetAt } : {}),
          });
          return;
        }

        // 退出码 0 也可能是失败（软拒绝 / CANCELED / ERROR status 已在事件里报过）；
        // 这里只在非 0 且尚未从事件里拿到错误时才补一条，避免重复报错。
        if (result.exitCode !== 0) {
          const failure = classifyAgyFailure({
            stderr: state.stderr,
            stdout: state.stdout,
            exitCode: result.exitCode,
          });
          terminalFailure = {
            code: failure.code,
            message: failure.message,
            retryable: failure.retryable,
            ...(failure.faultCode ? { faultCode: failure.faultCode } : {}),
            ...(failure.resetAt ? { resetAt: failure.resetAt } : {}),
          };
          input.emit({
            type: 'error',
            payload: {
              code: failure.code,
              message: failure.message,
              retryable: failure.retryable,
              ...(failure.faultCode ? { faultCode: failure.faultCode } : {}),
              ...(failure.resetAt ? { resetAt: failure.resetAt } : {}),
            },
          });
        }
        const status = input.signal.aborted || terminalStatus === 'CANCELED' ? 'canceled'
          : result.exitCode !== 0 || terminalStatus !== 'SUCCESS' ? 'failed' : 'succeeded';
        const fault = terminalFailure;
        resolve({
          ...result,
          status,
          ...(fault?.faultCode ? { faultCode: fault.faultCode } : {}),
          ...(fault?.resetAt ? { resetAt: fault.resetAt } : {}),
          ...(status !== 'succeeded' && fault
            ? { errorCode: fault.code, errorMessage: fault.message }
            : {}),
        });
      };

      child.once('error', (error: Error) => finish({ exitCode: null, signal: null }, error));
      child.once('close', (code: number | null, signal: string | null) =>
        finish({ exitCode: code, signal }),
      );
    });
  }

  pid(runId: string): number | undefined {
    return this.children.get(runId)?.pid;
  }

  async cancel(runId: string): Promise<void> {
    const child = this.children.get(runId);
    if (!child) return;
    const kill = this.options.killImpl ?? killProcessTree;
    kill(child);
    this.children.delete(runId);
  }
}

/** 便捷工厂，与 createWorkBuddyAdapter / createCozeAdapter 的用法保持一致。 */
export function createAntigravityAdapter(
  options: AntigravityAdapterOptions = {},
): AntigravityAdapter {
  return new AntigravityAdapter(options);
}

export type { RunEventInput };
