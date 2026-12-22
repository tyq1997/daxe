import { randomUUID } from 'node:crypto';
import type { NativeChatTurn } from './codex-chat.ts';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { killProcessTree } from './supervisor.ts';
import type { AgentAdapter, AgentCapabilities, AgentRunInput, AgentRunResult } from './types.ts';

export type ClaudeFailureCode =
  | 'AUTH_REQUIRED'
  | 'CLAUDE_NOT_INSTALLED'
  | 'RATE_LIMITED'
  | 'CLAUDE_EXIT'
  | 'CLAUDE_PARSE'
  | 'CLAUDE_RESULT_ERROR';

export interface ClaudeFailure {
  code: ClaudeFailureCode;
  message: string;
  retryable: boolean;
}

export interface ClaudeAdapterOptions {
  id?: string;
  name?: string;
  command?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  model?: string;
  allowedTools?: string[];
  permissionMode?: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan';
  maxTurns?: number;
  /** 测试注入平台；默认 process.platform（用于 .cmd/.bat shim 判断）。 */
  platform?: NodeJS.Platform;
  /** 测试注入：默认 spawn/spawnSync。 */
  spawnImpl?: (command: string, args: string[], options: Record<string, unknown>) => ChildProcess;
  detectImpl?: () => Promise<boolean>;
}

export interface ClaudeStreamEvent {
  type?: string;
  subtype?: string;
  session_id?: string;
  uuid?: string;
  is_error?: boolean;
  result?: string;
  usage?: { input_tokens?: number; output_tokens?: number };
  message?: {
    content?: Array<{
      type?: string;
      text?: string;
      id?: string;
      name?: string;
      input?: unknown;
      tool_use_id?: string;
      content?: unknown;
      is_error?: boolean;
    }>;
  };
}

/** 失败分类：未登录要明确提示 `claude auth login`，限流建议重试。 */
export function classifyClaudeFailure(stderr: string, exitCode: number | null): ClaudeFailure {
  const text = stderr.toLowerCase();
  if (/not logged in|please (?:run \/login|log in)|claude (?:auth )?login|authentication|unauthorized|invalid api key|\b401\b/.test(text)) {
    return {
      code: 'AUTH_REQUIRED',
      message: 'Claude Code 未登录或凭据无效，请检查 `claude auth status`',
      retryable: false,
    };
  }
  if (/command not found|enoent|is not recognized/.test(text)) {
    return {
      code: 'CLAUDE_NOT_INSTALLED',
      message: '未找到 claude CLI，请先安装 Claude Code 并确保在 PATH 中',
      retryable: false,
    };
  }
  if (/rate limit|429|too many requests/.test(text)) {
    return { code: 'RATE_LIMITED', message: 'Claude 限流，请稍后重试', retryable: true };
  }
  return {
    code: 'CLAUDE_EXIT',
    message: `Claude Code 退出码 ${exitCode ?? 'null'}${stderr ? `：${stderr.slice(0, 500)}` : ''}`,
    retryable: false,
  };
}

/** 解析一行 stream-json；坏行返回 null，由调用方记录一次 parse 错误。 */
export function parseClaudeLine(line: string): ClaudeStreamEvent | null {
  try {
    return JSON.parse(line) as ClaudeStreamEvent;
  } catch {
    return null;
  }
}

/**
 * Windows 的 npm shim 是 `.cmd`/`.bat`；无扩展名的 `claude` 也可能被 cmd.exe 解析。
 * 只在 Windows 使用 shell，且 prompt 走 stdin，避免把用户输入拼进命令行。
 */
export function needsShell(command: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'win32') return false;
  if (/\.(cmd|bat)$/i.test(command)) return true;
  return !/\.[a-z0-9]+$/i.test(command);
}

/**
 * Claude Code CLI 适配器。
 *
 * 默认命令：`claude -p <prompt> --output-format stream-json --verbose`。
 * 只把 CLI 的 stream-json 映射为 RunEvent；重试/超时/队列由 supervisor 负责。
 */
export class ClaudeCodeAdapter implements AgentAdapter {
  readonly id: string;
  readonly name: string;
  private readonly command: string;
  private readonly cwd?: string;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly model?: string;
  private readonly allowedTools?: string[];
  private readonly permissionMode?: string;
  private readonly maxTurns?: number;
  private readonly platform: NodeJS.Platform;
  private readonly spawnImpl: (command: string, args: string[], options: Record<string, unknown>) => ChildProcess;
  private readonly detectImpl?: () => Promise<boolean>;
  private readonly children = new Map<string, ChildProcess>();
  private readonly sessions = new Map<string, string>();

  constructor(options: ClaudeAdapterOptions = {}) {
    this.id = options.id ?? 'claude-code';
    this.name = options.name ?? 'Claude Code';
    this.command = options.command ?? 'claude';
    this.cwd = options.cwd;
    this.env = options.env;
    this.model = options.model;
    this.allowedTools = options.allowedTools;
    this.permissionMode = options.permissionMode;
    this.maxTurns = options.maxTurns;
    this.platform = options.platform ?? process.platform;
    this.spawnImpl = options.spawnImpl ?? ((command, args, spawnOptions) => spawn(command, args, spawnOptions));
    this.detectImpl = options.detectImpl;
  }

  capabilities(): AgentCapabilities {
    return { streaming: true, toolCalls: true, resumable: true };
  }

  async detect(): Promise<boolean> {
    if (this.detectImpl) return this.detectImpl();
    const result = spawnSync(this.command, ['--version'], {
      cwd: this.cwd,
      env: { ...process.env, ...this.env },
      stdio: 'ignore',
      windowsHide: true,
      timeout: 5_000,
      shell: needsShell(this.command, this.platform),
    });
    return result.status === 0;
  }

  start(input: AgentRunInput): Promise<AgentRunResult> {
    return this.run(input);
  }

  /** Daxe stores Claude's native session id independently of the short-lived run. */
  async runChat(input: AgentRunInput, sessionId?: string, native?: NativeChatTurn) {
    if (sessionId && !/^[a-zA-Z0-9_-]{1,160}$/.test(sessionId)) throw new Error('无效的 Claude 会话 ID');
    try {
      const result = await this.run(input, sessionId, native);
      return { ...result, sessionId: this.sessions.get(input.runId) };
    } finally {
      this.sessions.delete(input.runId);
    }
  }

  async resume(runId: string, _lastEventId: number, input: AgentRunInput): Promise<AgentRunResult> {
    const sessionId = this.sessions.get(runId);
    if (!sessionId) throw new Error(`没有可 resume 的 Claude session: ${runId}`);
    return this.run(input, sessionId);
  }

  async cancel(runId: string): Promise<void> {
    const child = this.children.get(runId);
    if (child) killProcessTree(child);
  }

  private run(input: AgentRunInput, resumeSessionId?: string, native?: NativeChatTurn): Promise<AgentRunResult> {
    return new Promise<AgentRunResult>((resolve) => {
      let child: ChildProcess;
      const streamingInput = Boolean(native?.onSteerReady || native?.images?.length);
      const pending = new Map<string, { resolve: (accepted: boolean) => void; reject: (error: Error) => void }>();
      let nativeSession = resumeSessionId;
      let announced = false;
      let accepting = streamingInput;
      const userMessage = (uuid: string, text: string, images: NativeChatTurn['images'] = []) => JSON.stringify({
        type: 'user', uuid, session_id: nativeSession ?? '', parent_tool_use_id: null,
        message: { role: 'user', content: [{ type: 'text', text },
          ...images.map(image => ({ type: 'image', source: { type: 'base64', media_type: image.mimeType, data: image.data } }))] },
      }) + '\n';
      const args = this.buildArgs(input.prompt, resumeSessionId);
      if (streamingInput) args.push('--input-format', 'stream-json', '--replay-user-messages');
      try {
        child = this.spawnImpl(this.command, args, {
          cwd: this.cwd,
          env: { ...process.env, ...this.env },
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: this.platform !== 'win32',
          windowsHide: true,
          shell: needsShell(this.command, this.platform),
        });
        // 子进程可能提前退出（EPIPE）：吞掉 stdin 错误，由 exit 码决定结果。
        child.stdin?.on('error', () => undefined);
        if (streamingInput) child.stdin?.write(userMessage(randomUUID(), input.prompt, native?.images));
        else child.stdin?.end(input.prompt);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.failure(input, { code: 'CLAUDE_NOT_INSTALLED', message, retryable: false });
        resolve({ exitCode: 1 });
        return;
      }
      this.children.set(input.runId, child);
      let stderr = '';
      let parseFailed = false;
      let resultFailure: ClaudeFailure | undefined;
      let finalized = false;
      const finalize = (code: number | null, signal: string | null, forced?: ClaudeFailure) => {
        if (finalized) return;
        finalized = true;
        accepting = false;
        for (const receipt of pending.values()) receipt.reject(new Error('Claude Code steer receipt missing'));
        pending.clear();
        this.children.delete(input.runId);
        input.signal.removeEventListener('abort', onAbort);
        const failure =
          forced ??
          resultFailure ??
          (parseFailed
            ? { code: 'CLAUDE_PARSE' as const, message: 'Claude stream-json 含无法解析的行', retryable: false }
            : undefined);
        if (failure) {
          input.emit({ type: 'error', payload: { ...failure } });
          input.emit({ type: 'done', payload: { status: 'failed', exitCode: code } });
        } else if (code === 0) {
          input.emit({ type: 'done', payload: { status: 'succeeded', exitCode: code } });
        } else {
          const classified = classifyClaudeFailure(stderr, code);
          input.emit({ type: 'error', payload: { ...classified } });
          input.emit({ type: 'done', payload: { status: 'failed', exitCode: code } });
        }
        resolve({ exitCode: code, signal });
      };
      const onAbort = () => killProcessTree(child);
      input.signal.addEventListener('abort', onAbort, { once: true });

      const lines = createInterface({ input: child.stdout! });
      lines.on('line', (line) => {
        input.heartbeat();
        if (!line.trim()) return;
        const event = parseClaudeLine(line);
        if (!event) {
          parseFailed = true;
          return;
        }
        if (streamingInput && native) {
          if (event.session_id && !announced) {
            nativeSession = event.session_id;
            if (resumeSessionId && nativeSession !== resumeSessionId) {
              killProcessTree(child);
              return;
            }
            announced = true;
            native.onSession({ id: nativeSession, title: input.prompt.trim().slice(0, 80),
              cwd: this.cwd ?? process.cwd(), updatedAt: new Date().toISOString() });
            native.onSteerReady?.(randomUUID(), (text, media) => {
              if (!accepting || input.signal.aborted || !child.stdin?.writable) return Promise.resolve(false);
              const uuid = randomUUID();
              return new Promise<boolean>((resolve, reject) => {
                pending.set(uuid, { resolve, reject });
                child.stdin!.write(userMessage(uuid, text, media?.images), error => {
                  if (error && pending.delete(uuid)) reject(error);
                });
              });
            });
          }
          if (event.type === 'user' && event.uuid) {
            const receipt = pending.get(event.uuid);
            if (receipt) {
              pending.delete(event.uuid);
              receipt.resolve(true);
            }
            native.onAccepted?.();
          }
          if (event.type === 'result') {
            accepting = false;
            // EOF prevents a new turn from being started after this run finishes.
            // Claude drains messages already admitted on this input stream.
            child.stdin?.end();
          }
        }
        const failure = this.handleEvent(input.runId, event, input);
        if (failure) resultFailure = failure;
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
        input.heartbeat();
      });
      child.once('error', (error) => {
        finalize(1, null, {
          code: 'CLAUDE_NOT_INSTALLED',
          message: `无法启动 claude：${error.message}`,
          retryable: false,
        });
      });
      child.once('close', (code, signal) => finalize(code, signal));
    });
  }

  private buildArgs(prompt: string, resumeSessionId?: string): string[] {
    // prompt 走 stdin，不拼入命令行；shell 仅用于 Windows .cmd shim。
    void prompt;
    const args = ['-p', '--output-format', 'stream-json', '--verbose'];
    if (this.model) args.push('--model', this.model);
    if (this.allowedTools?.length) args.push('--allowedTools', this.allowedTools.join(','));
    if (this.permissionMode) args.push('--permission-mode', this.permissionMode);
    if (this.maxTurns !== undefined) args.push('--max-turns', String(this.maxTurns));
    if (resumeSessionId) args.push('--resume', resumeSessionId);
    return args;
  }

  private handleEvent(runId: string, event: ClaudeStreamEvent, input: AgentRunInput): ClaudeFailure | null {
    if (event.session_id) this.sessions.set(runId, event.session_id);
    if (event.type === 'assistant') {
      for (const part of event.message?.content ?? []) {
        if (part.type === 'text' && part.text) input.emit({ type: 'text', payload: { text: part.text } });
        if (part.type === 'tool_use' && part.id && part.name) {
          input.emit({
            type: 'tool_call',
            payload: { callId: part.id, name: part.name, arguments: part.input },
          });
        }
      }
    }
    if (event.type === 'user') {
      for (const part of event.message?.content ?? []) {
        if (part.type === 'tool_result' && part.tool_use_id) {
          input.emit({
            type: 'tool_result',
            payload: {
              callId: part.tool_use_id,
              ok: part.is_error !== true,
              result: part.content,
            },
          });
        }
      }
    }
    if (event.type === 'result') {
      if (event.usage) {
        input.emit({
          type: 'usage',
          payload: {
            inputTokens: event.usage.input_tokens,
            outputTokens: event.usage.output_tokens,
          },
        });
      }
      if (event.is_error || event.subtype === 'error') {
        const classified = classifyClaudeFailure(event.result ?? '', null);
        if (classified.code === 'AUTH_REQUIRED' || classified.code === 'RATE_LIMITED') return classified;
        return {
          code: 'CLAUDE_RESULT_ERROR',
          message: event.result ? `Claude 返回错误：${event.result.slice(0, 500)}` : 'Claude 返回错误结果',
          retryable: false,
        };
      }
    }
    return null;
  }

  private failure(input: AgentRunInput, failure: ClaudeFailure): void {
    input.emit({ type: 'error', payload: { ...failure } });
    input.emit({ type: 'done', payload: { status: 'failed', exitCode: 1 } });
  }
}
