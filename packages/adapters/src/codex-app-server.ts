import { acpProgressKey, turnProgress } from './turn-progress.ts';
/**
 * TAN-11057：Codex App Server 原生线程适配器。
 *
 * 与 `codex.ts`（`codex exec --json`）完全独立：这里启动 `codex app-server`，
 * 通过 stdio 上的双向 JSON-RPC 完成 initialize / thread / turn 生命周期，
 * 并把服务端通知映射成 daxe 的 RunEvent。exec 入口保持兼容不变。
 *
 * 协议依据：https://developers.openai.com/codex/app-server/
 * 真实运行证据仍待已登录本机回放；所有协议细节均可由
 * `codex app-server generate-json-schema` 对当前 CLI 版本复核。
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { RunEventInput } from '@daex/protocol';
import {
  CODEX_APP_SERVER_METHODS,
  buildCodexAppServerArgs,
  codexAppServerApprovalResult,
  codexAppServerRequest,
  codexAppServerThreadStartParams,
  codexAppServerTurnStartParams,
  detectAccountFault,
  resetAtFromError,
  resetAtFromText,
  type CodexApproval,
  type CodexSandbox,
} from '@daex/core';
import {
  classifyCodexFailure,
  defaultResolveCommand,
  planLaunch,
  type CommandResolver,
} from './codex.ts';
import { killProcessTree } from './supervisor.ts';
import type {
  AgentAdapter,
  AgentCapabilities,
  AgentRunInput,
  AgentRunResult,
  ProcessSpec,
} from './types.ts';

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function nested(value: unknown, key: string): JsonRecord | undefined {
  return isRecord(value) ? isRecord(value[key]) ? (value[key] as JsonRecord) : undefined : undefined;
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function errorCodeOf(error: unknown): string {
  return isRecord(error) && typeof error['code'] === 'string' ? error['code'] : 'UNKNOWN';
}

function errorTextOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (isRecord(error) && typeof error['message'] === 'string') return error.message;
  return String(error);
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export interface CodexAppServerMessage {
  id?: number | string;
  method?: string;
  params?: JsonRecord;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown } | string;
}

/** 行分隔 JSON-RPC 拆包：半行跨 chunk 保留，CRLF 兼容。 */
export function splitJsonRpcLines(
  buffer: string,
  chunk: string,
): { lines: string[]; rest: string } {
  const parts = `${buffer}${chunk}`.split(/\r?\n/);
  const rest = parts.pop() ?? '';
  return { lines: parts.map((line) => line.trim()).filter(Boolean), rest };
}

export function parseJsonRpcLine(line: string): CodexAppServerMessage | null {
  try {
    const value = JSON.parse(line) as unknown;
    return isRecord(value) ? (value as CodexAppServerMessage) : null;
  } catch {
    return null;
  }
}

/**
 * 按标识去重状态通知。未带序号的流式片段可能连续出现相同文本，按到达顺序透传。
 */
export function notificationDedupeKey(message: CodexAppServerMessage): string | null {
  if (!message.method || message.id !== undefined) return null;
  if (message.method.endsWith('/delta') || message.method === 'session/update') return null;
  const params = message.params ?? {};
  const item = nested(params, 'item');
  const turn = nested(params, 'turn');
  const thread = nested(params, 'thread');
  const { threadId, turnId } = turnRefOf(message);
  if (item && !message.method.includes('delta')) {
    const id = str(item['id']);
    if (id) return stable([message.method, threadId, turnId, id]);
  }
  if (turn && turnId) {
    return stable([message.method, threadId, turnId, turn['status']]);
  }
  if (thread && message.method === 'thread/started') {
    const id = str(thread['id']);
    if (id) return `${message.method}:${id}`;
  }
  return `${message.method}:${stable(params)}`;
}

function assistantText(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string' && value.length > 0);
}

export interface CodexAppServerChannelOptions {
  write: (line: string, onWritten?: () => void) => void;
  onNotification?: (message: CodexAppServerMessage) => void;
  onServerRequest?: (
    message: CodexAppServerMessage,
  ) => JsonRecord | Promise<JsonRecord>;
  requestTimeoutMs?: number;
}

type PendingRequest = {
  progress?: (message: CodexAppServerMessage) => void;
  resolve: (message: CodexAppServerMessage) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};

/** 双向 JSON-RPC 通道：请求按 id 关联，通知去重，服务端请求可回复。 */
export class CodexAppServerChannel {
  private buffer = '';
  private nextId = 0;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly seen = new Map<string, true>();
  private closedError: Error | null = null;
  private readonly options: CodexAppServerChannelOptions;

  constructor(options: CodexAppServerChannelOptions) {
    this.options = options;
  }

  request(
    method: string,
    params: JsonRecord = {},
    timeoutMs = this.options.requestTimeoutMs ?? 30_000,
    onWritten?: () => void,
  ): Promise<CodexAppServerMessage> {
    if (this.closedError) return Promise.reject(this.closedError);
    const id = this.nextId++;
    return new Promise<CodexAppServerMessage>((resolve, reject) => {
      const hasTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;
      const timer = hasTimeout
        ? setTimeout(() => {
            this.pending.delete(id);
            reject(new Error(`app-server 请求超时：${method}`));
          }, timeoutMs)
        : undefined;
      timer?.unref?.();
      const pending: PendingRequest = { resolve, reject, timer };
      if (timer && method === 'session/prompt' && typeof params['sessionId'] === 'string') {
        const fresh = turnProgress();
        pending.progress = message => {
          if (message.params?.['sessionId'] === params['sessionId'] &&
              fresh(acpProgressKey(message.params?.['update']))) timer.refresh();
        };
      }
      this.pending.set(id, pending);
      this.write(codexAppServerRequest(id, method, params), onWritten);
    });
  }

  notify(method: string, params: JsonRecord = {}): void {
    this.write({ method, params });
  }

  feed(chunk: string): void {
    // 大型历史响应会跨数百个片段，收到行尾前避免反复扫描已读取的 JSON。
    if (!chunk.includes('\n')) {
      this.buffer += chunk;
      return;
    }
    const { lines, rest } = splitJsonRpcLines(this.buffer, chunk);
    this.buffer = rest;
    for (const line of lines) {
      const message = parseJsonRpcLine(line);
      if (message) this.handle(message);
    }
  }

  /** 进程退出时 flush 没有尾换行的最后一条消息。 */
  flush(): void {
    if (this.buffer.trim()) {
      const message = parseJsonRpcLine(this.buffer);
      if (message) this.handle(message);
    }
    this.buffer = '';
  }

  close(error?: Error): void {
    this.closedError = error ?? new Error('app-server 通道已关闭');
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(this.closedError);
    }
    this.pending.clear();
  }

  private write(message: CodexAppServerMessage, onWritten?: () => void): void {
    if (this.closedError) throw this.closedError;
    this.options.write(`${JSON.stringify(message)}\n`, onWritten);
  }

  private handle(message: CodexAppServerMessage): void {
    const id = message.id;
    if (id !== undefined) {
      if (message.method) {
        void this.replyServerRequest(message);
        return;
      }
      const pending = this.pending.get(Number(id));
      if (!pending) return;
      if (pending.timer) clearTimeout(pending.timer);
      this.pending.delete(Number(id));
      if (message.error !== undefined) {
        const detail =
          typeof message.error === 'string'
            ? message.error
            : message.error.message ?? 'app-server 返回错误';
        pending.reject(new Error(detail, { cause: typeof message.error === 'string' ? undefined : message.error.data }));
      } else {
        pending.resolve(message);
      }
      return;
    }
    if (!message.method) return;
    const key = notificationDedupeKey(message);
    if (key) {
      if (this.seen.has(key)) return;
      this.seen.set(key, true);
      if (this.seen.size > 2000) {
        const oldest = this.seen.keys().next().value;
        if (oldest !== undefined) this.seen.delete(oldest);
      }
    }
    if (message.method === 'session/update') {
      for (const request of this.pending.values()) request.progress?.(message);
    }
    this.options.onNotification?.(message);
  }

  private async replyServerRequest(message: CodexAppServerMessage): Promise<void> {
    try {
      const result = (await this.options.onServerRequest?.(message)) ?? {};
      if (this.closedError) return;
      this.write({ id: message.id, result });
    } catch (error) {
      if (this.closedError) return;
      this.write({
        id: message.id,
        error: {
          code: -32000,
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }
}

export interface CodexAppServerMapContext {
  threadId?: string;
  turnId?: string;
  streamedItems?: Set<string>;
  reportedFailure?: AppServerFailure;
}

export interface AppServerNotificationResult {
  events: RunEventInput[];
  terminal?: 'completed' | 'failed' | 'interrupted';
  failure?: AppServerFailure;
}

function errorMessage(value: unknown): string | undefined {
  if (typeof value === 'string') return str(value);
  if (isRecord(value)) return str(value['message']) ?? str(value['text']);
  return undefined;
}

type AppServerFailure = Extract<RunEventInput, { type: 'error' }>['payload'];

function classifyAppServerFailure(
  error: unknown,
  stderr?: string,
  now: Date = new Date(),
): AppServerFailure {
  const text = [errorMessage(error), stderr].filter(Boolean).join('\n');
  const info = isRecord(error) ? error['codexErrorInfo'] : undefined;
  const httpErrors = [
    'httpConnectionFailed',
    'responseStreamConnectionFailed',
    'responseStreamDisconnected',
    'responseTooManyFailedAttempts',
  ];
  const transport = httpErrors.find((kind) => nested(info, kind));
  const wireStatus = transport ? nested(info, transport)?.['httpStatusCode'] : undefined;
  const status =
    typeof wireStatus === 'number' &&
    Number.isInteger(wireStatus) &&
    wireStatus >= 400 &&
    wireStatus <= 599
      ? wireStatus
      : Number(
          text.match(/\b(?:HTTP(?: status(?: code)?)?|unexpected status(?: code)?)\s*[:=]?\s*([45]\d\d)\b/i)?.[1],
        );
  const legacy = classifyCodexFailure({ stderr: text, now }).code;
  let faultCode = detectAccountFault(text);
  if (info === 'usageLimitExceeded') faultCode = 'quota-exhausted';
  else if (info === 'rateLimitExceeded' && faultCode !== 'quota-exhausted') {
    faultCode = 'rate-limited';
  }
  const resetAt =
    faultCode === 'quota-exhausted' || faultCode === 'rate-limited'
      ? resetAtFromError(error, now) ?? resetAtFromText(text, now)
      : undefined;
  const hasStatus = Number.isInteger(status);
  const prefix = hasStatus ? `HTTP ${status}，` : '';

  // 上游正文和 additionalDetails 可能回显凭据或请求字段值。只回写固定摘要和状态码。
  if (
    status === 400 ||
    (!hasStatus && (info === 'badRequest' || /\binvalid_request_error\b/i.test(text)))
  ) {
    return { code: 'INVALID_REQUEST', message: `${prefix}Codex 模型请求被拒绝`, retryable: false };
  }
  if (
    status === 403 ||
    faultCode === 'permission-denied' ||
    (!hasStatus && info === 'forbidden')
  ) {
    return {
      code: 'PERMISSION',
      message: `${prefix}Codex 账号权限受限或被风控拦截`,
      retryable: false,
      faultCode: 'permission-denied',
    };
  }
  if (
    status === 401 ||
    (!hasStatus && (info === 'unauthorized' || legacy === 'AUTH'))
  ) {
    return {
      code: 'AUTH',
      message: `${prefix}Codex 未登录或模型凭据无效`,
      retryable: false,
      faultCode: 'credentials-missing',
    };
  }
  if (
    status === 429 ||
    (!hasStatus && (info === 'usageLimitExceeded' || info === 'rateLimitExceeded' || legacy === 'QUOTA'))
  ) {
    return {
      code: 'QUOTA',
      message: `${prefix}Codex 模型配额不足或请求受限`,
      retryable: true,
      ...(faultCode ? { faultCode } : {}),
      ...(resetAt ? { resetAt } : {}),
    };
  }
  if (transport || status >= 500 || info === 'internalServerError' || legacy === 'NETWORK') {
    return { code: 'NETWORK', message: `${prefix}Codex 模型服务连接失败`, retryable: true };
  }
  if (info === 'sandboxError' || legacy === 'SANDBOX') {
    return { code: 'SANDBOX', message: 'Codex 沙箱拒绝操作', retryable: false };
  }
  if (legacy === 'ARGS') {
    return { code: 'ARGS', message: 'Codex CLI 不接受当前启动参数', retryable: false };
  }
  return { code: 'TURN_FAILED', message: `${prefix}Codex App Server 未能完成当前轮次`, retryable: false };
}

function usageOf(value: unknown): RunEventInput | null {
  const usage = nested(value, 'usage') ?? nested(value, 'tokenUsage');
  if (!usage) return null;
  const inputTokens = usage['inputTokens'] ?? usage['input_tokens'];
  const outputTokens = usage['outputTokens'] ?? usage['output_tokens'];
  if (typeof inputTokens !== 'number' && typeof outputTokens !== 'number') return null;
  return {
    type: 'usage',
    payload: {
      ...(typeof inputTokens === 'number' ? { inputTokens } : {}),
      ...(typeof outputTokens === 'number' ? { outputTokens } : {}),
    },
  };
}

/** App Server 通知 → daxe RunEvent；无关 thread/turn 的通知直接忽略。 */
export function mapAppServerNotification(
  message: CodexAppServerMessage,
  context: CodexAppServerMapContext = {},
): AppServerNotificationResult {
  const events: RunEventInput[] = [];
  const method = message.method ?? '';
  const params = message.params ?? {};
  const { threadId, turnId } = turnRefOf(message);
  const turn = nested(params, 'turn');
  if (context.threadId && threadId && threadId !== context.threadId) return { events };
  if (
    context.turnId &&
    turnId &&
    turnId !== context.turnId &&
    !method.startsWith('thread/')
  ) {
    return { events };
  }
  // 终态必须明确属于当前 thread + turn。
  if (
    (method === 'turn/completed' || method === 'turn/failed') &&
    ((context.threadId && threadId !== context.threadId) ||
      (context.turnId && turnId !== context.turnId))
  ) {
    return { events };
  }
  const item = nested(params, 'item');
  const itemId = str(item?.['id']) ?? str(params['itemId']);
  const result: AppServerNotificationResult = { events };

  if (method === 'thread/started') {
    events.push({
      type: 'status',
      payload: {
        status: 'running',
        detail: `codex thread ${threadId ?? ''}`.trim(),
        ...(threadId ? { upstreamSessionId: threadId } : {}),
      },
    });
    return result;
  }
  if (method === 'turn/started') {
    events.push({
      type: 'status',
      payload: {
        status: 'running',
        detail: `codex thread ${threadId ?? ''} turn ${turnId ?? ''}`.trim(),
        ...(threadId ? { upstreamSessionId: threadId } : {}),
      },
    });
    return result;
  }
  if (method === 'item/started') {
    const type = str(item?.['type']) ?? 'unknown';
    if (type === 'commandExecution' || type === 'fileChange') {
      events.push({
        type: 'tool_call',
        payload: {
          callId: itemId ?? `item-${Date.now()}`,
          name: type === 'commandExecution' ? 'shell' : 'patch',
          arguments: {
            ...(str(item?.['command']) ? { command: str(item?.['command']) } : {}),
            ...(str(item?.['cwd']) ? { cwd: str(item?.['cwd']) } : {}),
          },
        },
      });
      return result;
    }
    events.push({ type: 'status', payload: { status: 'running', detail: `item ${type}` } });
    return result;
  }
  if (method === 'item/agentMessage/delta' || method === 'item/reasoning/delta') {
    const delta = assistantText(params['delta'], item?.['text'], params['text']);
    if (delta) {
      events.push({ type: 'text', payload: { text: delta } });
      if (itemId) context.streamedItems?.add(itemId);
    }
    return result;
  }
  if (method === 'item/completed') {
    const type = str(item?.['type']) ?? 'unknown';
    if (type === 'agentMessage' || type === 'reasoning') {
      const text = assistantText(item?.['text'], item?.['message']);
      if (text && !(itemId && context.streamedItems?.has(itemId))) {
        events.push({ type: 'text', payload: { text } });
      }
      return result;
    }
    if (type === 'commandExecution') {
      const exitCode = item?.['exitCode'] ?? item?.['exit_code'];
      events.push({
        type: 'tool_result',
        payload: {
          callId: itemId ?? `item-${Date.now()}`,
          ok: (typeof exitCode === 'number' ? exitCode : 0) === 0,
          result: {
            ...(str(item?.['command']) ? { command: str(item?.['command']) } : {}),
            output:
              str(item?.['aggregatedOutput']) ?? str(item?.['aggregated_output']) ?? '',
          },
        },
      });
      return result;
    }
    if (type === 'fileChange') {
      const changes = Array.isArray(item?.['changes']) ? item['changes'] : [];
      for (const change of changes) {
        const path = str(nested(change, 'path') ?? change);
        if (path) events.push({ type: 'artifact', payload: { path } });
      }
      return result;
    }
    if (type === 'error') {
      events.push({ type: 'error', payload: classifyAppServerFailure(item) });
      return result;
    }
    events.push({ type: 'status', payload: { status: 'running', detail: `item ${type}` } });
    return result;
  }
  if (method === 'turn/completed' || method === 'turn/failed') {
    const status = method === 'turn/failed' ? 'failed' : str(turn?.['status']);
    if (status !== 'failed' && status !== 'interrupted' && status !== 'completed') return result;
    const usage = usageOf(params) ?? usageOf(turn);
    if (usage) events.push(usage);
    if (status === 'failed') {
      const classified = classifyAppServerFailure(
        turn?.['error'] ?? params['error'] ?? params['message'],
      );
      const failure = classified.code === 'TURN_FAILED'
        ? (context.reportedFailure ?? classified)
        : classified;
      events.push({ type: 'error', payload: failure });
      events.push({
        type: 'done',
        payload: {
          status: 'failed',
          exitCode: null,
          ...(failure.faultCode ? { faultCode: failure.faultCode } : {}),
          ...(failure.resetAt ? { resetAt: failure.resetAt } : {}),
        },
      });
      result.failure = failure;
      result.terminal = 'failed';
    } else if (status === 'interrupted') {
      events.push({ type: 'done', payload: { status: 'canceled', exitCode: null } });
      result.terminal = 'interrupted';
    } else {
      events.push({ type: 'done', payload: { status: 'succeeded', exitCode: null } });
      result.terminal = 'completed';
    }
    return result;
  }
  if (method === 'error') {
    if (context.threadId && (threadId !== context.threadId || turnId !== context.turnId)) return result;
    const failure = classifyAppServerFailure(params['error'] ?? params['message']);
    if (params['terminal'] === true && params['willRetry'] !== true) {
      events.push({ type: 'error', payload: failure });
      events.push({
        type: 'done',
        payload: {
          status: 'failed',
          exitCode: null,
          ...(failure.faultCode ? { faultCode: failure.faultCode } : {}),
          ...(failure.resetAt ? { resetAt: failure.resetAt } : {}),
        },
      });
      result.failure = failure;
      result.terminal = 'failed';
    } else if (params['willRetry'] === false) {
      // Codex 同时发送 error 和 turn/completed。保留摘要，由终态统一写一次。
      result.failure = failure;
    } else {
      events.push({ type: 'error', payload: failure });
    }
    return result;
  }
  return result;
}

export interface CodexAppServerTurnRef {
  threadId: string;
  turnId: string;
}

function turnRefOf(message: CodexAppServerMessage): { threadId?: string; turnId?: string } {
  const params = message.params ?? {};
  return {
    threadId: str(nested(params, 'thread')?.['id']) ?? str(params['threadId']),
    turnId: str(nested(params, 'turn')?.['id']) ?? str(params['turnId']),
  };
}

/**
 * 只有同一 thread + turn 的终态才能结束当前轮。
 * 并行轮次或上一轮迟到的 turn/completed（即使 thread 相同）一律忽略。
 */
export function isCodexAppServerTurnTerminal(
  message: CodexAppServerMessage,
  ref: CodexAppServerTurnRef,
): boolean {
  const method = message.method ?? '';
  if (method !== 'turn/completed' && method !== 'turn/failed') return false;
  const ids = turnRefOf(message);
  return ids.threadId === ref.threadId && ids.turnId === ref.turnId;
}

/**
 * 从整轮通知里收集 agentMessage 文本：按 threadId + turnId 过滤，
 * delta 与 completed 去重，reasoning / 工具输出不计入回读结果。
 */
export function collectCodexAppServerTurnText(
  messages: readonly CodexAppServerMessage[],
  ref: CodexAppServerTurnRef,
): string {
  const textByItem = new Map<string, string>();
  const completedItems = new Set<string>();

  for (const message of messages) {
    const ids = turnRefOf(message);
    if (ids.threadId !== ref.threadId || ids.turnId !== ref.turnId) continue;
    const method = message.method ?? '';
    const params = message.params ?? {};
    const item = nested(params, 'item');
    const itemId = str(item?.['id']) ?? str(params['itemId']) ?? '';

    if (method === 'item/agentMessage/delta') {
      const delta = assistantText(params['delta'], item?.['text'], params['text']);
      if (delta && !completedItems.has(itemId)) {
        textByItem.set(itemId, `${textByItem.get(itemId) ?? ''}${delta}`);
      }
      continue;
    }

    if (method === 'item/completed' && str(item?.['type']) === 'agentMessage'
      && !completedItems.has(itemId)) {
      const text = assistantText(item?.['text'], item?.['message']);
      if (text) textByItem.set(itemId, text);
      completedItems.add(itemId);
    }
  }
  return [...textByItem.values()].join('');
}

export interface CodexAppServerIdentity {
  /** 设备标识，来自 C01 连接身份；续接必须一致。 */
  deviceId: string;
  /** 团队标识；跨团队续接直接拒绝。 */
  teamId: string;
  accountRef: string;
  sessionKey: string;
  /** 实际 spawn cwd；跨目录续接直接拒绝。 */
  cwd: string;
}

export interface CodexAppServerSessionRecord extends CodexAppServerIdentity {
  threadId: string;
  runIds: string[];
  createdAt: string;
  updatedAt: string;
}

export function normalizeAppServerCwd(cwd: string): string {
  const normalized = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized || '/';
}

/** 身份不一致 / run 被其他会话占用时使用；details 可供 API 映射成 rebind-required。 */
export class CodexAppServerIdentityError extends Error {
  readonly code = 'SESSION_MISMATCH';

  readonly details: JsonRecord;

  constructor(message: string, details: JsonRecord = {}) {
    super(message);
    this.name = 'CodexAppServerIdentityError';
    this.details = details;
  }
}

/** 本地会话状态损坏/不可读：必须显式拒绝续接，不能静默当作空绑定。 */
export class CodexAppServerStateError extends Error {
  readonly code = 'SESSION_STATE_UNREADABLE';

  readonly details: JsonRecord;

  override readonly cause?: unknown;

  constructor(message: string, details: JsonRecord = {}, cause?: unknown) {
    super(message);
    this.name = 'CodexAppServerStateError';
    this.details = details;
    this.cause = cause;
  }
}

/**
 * 跨进程保存 thread ↔ 设备/团队/cwd/run 身份。
 * 默认目录在 Daxe 数据目录下，测试与运行器可传专用目录。
 */
export class CodexAppServerSessionStore {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
  }

  private sessionPath(threadId: string): string {
    const hash = createHash('sha256').update(threadId).digest('hex').slice(0, 32);
    return join(this.dir, `${hash}.json`);
  }

  private runsPath(): string {
    return join(this.dir, 'runs.json');
  }

  private readRuns(): Record<string, string> {
    const path = this.runsPath();
    let raw: string;
    try {
      raw = readFileSync(path, 'utf8');
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT') return {};
      throw new CodexAppServerStateError(
        `无法读取运行绑定 ${path}：${errorTextOf(error)}`,
        { kind: 'state-unreadable', action: 'inspect-state', path, reason: errorCodeOf(error) },
        error,
      );
    }
    let value: unknown;
    try {
      value = JSON.parse(raw) as unknown;
    } catch (error) {
      throw new CodexAppServerStateError(
        `运行绑定 ${path} 已损坏：${errorTextOf(error)}`,
        { kind: 'state-corrupt', action: 'inspect-state', path, reason: 'INVALID_JSON' },
        error,
      );
    }
    if (!isRecord(value)) {
      throw new CodexAppServerStateError(`运行绑定 ${path} 不是 JSON 对象`, {
        kind: 'state-corrupt',
        action: 'inspect-state',
        path,
        reason: 'INVALID_SHAPE',
      });
    }
    const runs: Record<string, string> = {};
    for (const [runId, threadId] of Object.entries(value)) {
      const run = str(runId);
      const thread = str(threadId);
      if (!run || !thread) {
        throw new CodexAppServerStateError(`运行绑定 ${path} 含无效条目`, {
          kind: 'state-corrupt',
          action: 'inspect-state',
          path,
          reason: 'INVALID_ENTRY',
        });
      }
      runs[run] = thread;
    }
    return runs;
  }

  private acquireRunsLock(): () => void {
    const path = `${this.runsPath()}.lock`;
    const deadline = Date.now() + 5_000;
    for (;;) {
      let fd: number | undefined;
      try {
        fd = openSync(path, 'wx');
      } catch (error) {
        if (errorCodeOf(error) !== 'EEXIST') {
          throw new CodexAppServerStateError(
            `无法创建运行绑定锁 ${path}：${errorTextOf(error)}`,
            { kind: 'state-unreadable', action: 'inspect-state', path, reason: errorCodeOf(error) },
            error,
          );
        }
        let stale = false;
        try {
          stale = Date.now() - statSync(path).mtimeMs > 30_000;
        } catch {
          stale = false;
        }
        if (stale) {
          try {
            unlinkSync(path);
          } catch {
            // 另一个进程可能刚好清理，继续重试。
          }
        }
        if (Date.now() >= deadline) {
          throw new CodexAppServerStateError(`运行绑定锁 ${path} 等待超时`, {
            kind: 'state-locked',
            action: 'retry',
            path,
          });
        }
        sleepSync(20);
        continue;
      }
      return () => {
        try {
          if (fd !== undefined) closeSync(fd);
        } catch {
          // 锁文件清理失败不覆盖原始结果。
        }
        try {
          unlinkSync(path);
        } catch {
          // 同上。
        }
      };
    }
  }

  private writeRunsAtomic(runs: Record<string, string>): void {
    const target = this.runsPath();
    const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temp, `${JSON.stringify(runs, null, 2)}\n`, { flag: 'wx' });
    try {
      renameSync(temp, target);
    } catch (error) {
      try {
        unlinkSync(temp);
      } catch {
        // 保留原始错误。
      }
      throw new CodexAppServerStateError(
        `无法原子写入运行绑定 ${target}：${errorTextOf(error)}`,
        { kind: 'state-unwritable', action: 'inspect-state', path: target, reason: errorCodeOf(error) },
        error,
      );
    }
  }

  /** 读-改-写事务：锁内重读，写入同一 runId 幂等，不覆盖并发新增的绑定。 */
  private withRunsTransaction<T>(mutate: (runs: Record<string, string>) => T): T {
    const release = this.acquireRunsLock();
    try {
      const runs = this.readRuns();
      const result = mutate(runs);
      this.writeRunsAtomic(runs);
      return result;
    } finally {
      release();
    }
  }

  assertRunFree(runId: string): void {
    const bound = str(this.readRuns()[runId]);
    if (bound) {
      throw new CodexAppServerIdentityError(`运行 ${runId} 已绑定到线程 ${bound}`, {
        kind: 'rebind-required',
        action: 'rebind',
        runId,
        threadId: bound,
      });
    }
  }

  bind(record: CodexAppServerSessionRecord): void {
    this.withRunsTransaction((runs) => {
      const runId = record.runIds[0] ?? '';
      if (runId) {
        const bound = str(runs[runId]);
        if (bound) {
          throw new CodexAppServerIdentityError(`运行 ${runId} 已绑定到线程 ${bound}`, {
            kind: 'rebind-required',
            action: 'rebind',
            runId,
            threadId: bound,
          });
        }
      }
      writeFileSync(this.sessionPath(record.threadId), `${JSON.stringify(record, null, 2)}\n`);
      for (const id of record.runIds) {
        if (id) runs[id] = record.threadId;
      }
    });
  }

  load(threadId: string): CodexAppServerSessionRecord | null {
    const path = this.sessionPath(threadId);
    let raw: string;
    try {
      raw = readFileSync(path, 'utf8');
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT') return null;
      throw new CodexAppServerStateError(
        `无法读取会话身份 ${path}：${errorTextOf(error)}`,
        { kind: 'state-unreadable', action: 'inspect-state', path, reason: errorCodeOf(error) },
        error,
      );
    }
    let value: unknown;
    try {
      value = JSON.parse(raw) as unknown;
    } catch (error) {
      throw new CodexAppServerStateError(
        `会话身份 ${path} 已损坏：${errorTextOf(error)}`,
        { kind: 'state-corrupt', action: 'inspect-state', path, reason: 'INVALID_JSON' },
        error,
      );
    }
    if (!isRecord(value) || !Array.isArray(value['runIds'])) {
      throw new CodexAppServerStateError(`会话身份 ${path} 结构无效`, {
        kind: 'state-corrupt',
        action: 'inspect-state',
        path,
        reason: 'INVALID_SHAPE',
      });
    }
    return value as unknown as CodexAppServerSessionRecord;
  }

  /** 续接前调用：身份字段任一不符即拒绝，不允许跨团队/跨目录复用 thread。 */
  assertResume(
    threadId: string,
    identity: CodexAppServerIdentity,
    runId: string,
  ): CodexAppServerSessionRecord {
    const record = this.load(threadId);
    if (!record) {
      throw new CodexAppServerIdentityError(`未找到线程 ${threadId} 的本地身份记录`, {
        kind: 'rebind-required',
        action: 'rebind',
        threadId,
      });
    }
    const mismatches = (Object.keys(identity) as Array<keyof CodexAppServerIdentity>).filter(
      (key) => record[key] !== identity[key],
    );
    if (mismatches.length > 0) {
      throw new CodexAppServerIdentityError(
        `线程 ${threadId} 的设备/团队/目录身份不一致：${mismatches.join(', ')}`,
        {
          kind: 'rebind-required',
          action: 'rebind',
          threadId,
          mismatches,
        },
      );
    }
    const updated = {
      ...record,
      runIds: [...record.runIds.filter((id) => id !== runId), runId],
      updatedAt: new Date().toISOString(),
    };
    this.withRunsTransaction((runs) => {
      if (runId) {
        const bound = str(runs[runId]);
        if (bound && bound !== threadId) {
          throw new CodexAppServerIdentityError(`运行 ${runId} 已绑定到线程 ${bound}`, {
            kind: 'rebind-required',
            action: 'rebind',
            runId,
            threadId: bound,
          });
        }
        runs[runId] = threadId;
      }
      writeFileSync(this.sessionPath(threadId), `${JSON.stringify(updated, null, 2)}\n`);
    });
    return updated;
  }
}

/**
 * 显式审批授权：一次授权只绑定一个具体请求，消费后即失效。
 * 任一字段不匹配即退回缺省拒绝；不提供全局“本次运行全部允许”。
 */
export interface CodexAppServerApprovalGrant {
  /** 仅该运行可消费，防止跨运行复用授权。 */
  runId?: string;
  /** 仅该 thread 的审批请求可消费。 */
  threadId?: string;
  /** 仅该协议层 approvalId 可消费（不把 itemId 当 approvalId）。 */
  approvalId?: string | number;
  /** 仅该 JSON-RPC wire request id 可消费。 */
  requestId?: string | number;
  /** 仅该服务端方法可消费。 */
  method?: string;
  /** 命令必须包含该文本；用于限定到无害的验证动作。 */
  commandIncludes?: string;
  /** 明确决定；accept 消费一次后失效。 */
  decision: 'accept' | 'reject';
}

export interface CodexAppServerOptions {
  binary?: string;
  cwd?: string;
  model?: string;
  sandbox?: CodexSandbox;
  approval?: CodexApproval;
  /**
   * 兼容旧配置的运行级决定：仅授权本轮第一个具体审批请求，之后一律拒绝。
   * 缺省拒绝（fail-closed）；显式 approvalGrants 存在时此字段不参与决策。
   */
  approvalDecision?: 'accept' | 'reject';
  /** 逐请求显式授权；每项最多消费一次。 */
  approvalGrants?: readonly CodexAppServerApprovalGrant[];
  identity?: Partial<CodexAppServerIdentity>;
  stateDir?: string;
  store?: CodexAppServerSessionStore;
  /** 续接时的上游 thread id（由 C01 连接记录提供）。 */
  resumeThreadId?: string;
  env?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
  spawnImpl?: (spec: ProcessSpec, options: Record<string, unknown>) => ChildProcess;
  killImpl?: (child: ChildProcess) => void;
  detectImpl?: () => { ok: boolean; version?: string; detail?: string };
  resolveCommand?: CommandResolver;
}

const APPROVAL_METHODS = new Set<string>([
  CODEX_APP_SERVER_METHODS.approvalCommand,
  CODEX_APP_SERVER_METHODS.approvalFile,
  CODEX_APP_SERVER_METHODS.approvalPermissions,
  CODEX_APP_SERVER_METHODS.legacyApprovalCommand,
  CODEX_APP_SERVER_METHODS.legacyApprovalFile,
]);

function threadIdFrom(message: CodexAppServerMessage): string | undefined {
  const result = nested(message.result, 'thread');
  return str(result?.['id']) ?? str(result?.['sessionId']);
}

/**
 * 审批请求的唯一身份：wire requestId 是授权主体，itemId / turnId 只是所属条目与轮次。
 * 协议层 approvalId 来自 params.approvalId，缺失时不得用 itemId 或 wire id 顶替。
 */
function approvalIdentity(
  message: CodexAppServerMessage,
  runId: string,
): {
  key: string;
  requestId: string;
  approvalId: string;
  method: string;
  threadId: string;
  turnId: string;
  itemId: string;
  command: string;
  cwd: string;
} {
  const params = message.params ?? {};
  const rawRequestId = message.id;
  const requestId =
    typeof rawRequestId === 'number' || typeof rawRequestId === 'string'
      ? String(rawRequestId)
      : 'unknown';
  const rawApprovalId = params['approvalId'];
  const approvalId =
    typeof rawApprovalId === 'number' || typeof rawApprovalId === 'string'
      ? String(rawApprovalId)
      : '';
  const method = message.method ?? '';
  const threadId = str(params['threadId']) ?? '';
  const turnId = str(params['turnId']) ?? '';
  const itemId = str(params['itemId']) ?? '';
  const command = str(params['command']) ?? '';
  const cwd = str(params['cwd']) ?? '';
  return {
    key: [runId, requestId, threadId, turnId, method, itemId, approvalId, command, cwd].join(
      '\u0000',
    ),
    requestId,
    approvalId,
    method,
    threadId,
    turnId,
    itemId,
    command,
    cwd,
  };
}

export interface ApprovalDecisionContext {
  runId: string;
  identity: ReturnType<typeof approvalIdentity>;
}

/** 显式授权是否覆盖该请求；缺省字段表示不限。 */
export function approvalGrantMatches(
  grant: CodexAppServerApprovalGrant,
  context: ApprovalDecisionContext,
): boolean {
  const { runId, identity } = context;
  return (
    (!grant.runId || grant.runId === runId) &&
    (!grant.threadId || grant.threadId === identity.threadId) &&
    (grant.approvalId === undefined || String(grant.approvalId) === identity.approvalId) &&
    (grant.requestId === undefined || String(grant.requestId) === identity.requestId) &&
    (!grant.method || grant.method === identity.method) &&
    (!grant.commandIncludes || identity.command.includes(grant.commandIncludes))
  );
}

export class CodexAppServerAdapter implements AgentAdapter {
  readonly id = 'codex-app-server';
  readonly name = 'Codex App Server (native thread)';

  private readonly children = new Map<string, ChildProcess>();
  private readonly channels = new Map<string, CodexAppServerChannel>();
  private readonly cancels = new Map<string, () => void>();
  private detection: { ok: boolean; version?: string; detail?: string } | null = null;
  private readonly options: CodexAppServerOptions;

  constructor(options: CodexAppServerOptions = {}) {
    this.options = options;
  }

  buildSpec(): ProcessSpec {
    const args = buildCodexAppServerArgs();
    return {
      command: this.options.binary ?? 'codex',
      args,
      ...(this.options.cwd ? { cwd: this.options.cwd } : {}),
      ...(this.options.env ? { env: this.options.env } : {}),
    };
  }

  capabilities(): AgentCapabilities {
    return { streaming: true, toolCalls: true, resumable: true };
  }

  detect(): Promise<boolean> {
    return Promise.resolve(this.detectDetailed().ok);
  }

  detectDetailed(): { ok: boolean; version?: string; detail?: string } {
    if (this.detection) return this.detection;
    if (this.options.detectImpl) {
      this.detection = this.options.detectImpl();
      return this.detection;
    }
    const binary = this.options.binary ?? 'codex';
    const plan = planLaunch(
      binary,
      ['--version'],
      this.options.resolveCommand ?? defaultResolveCommand,
    );
    const result = spawnSync(plan.command, plan.args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 5_000,
    });
    const stdout = (result.stdout ?? '').trim();
    if (result.error || result.status !== 0) {
      this.detection = {
        ok: false,
        detail: result.error?.message ?? (result.stderr ?? '').trim() ?? `exit ${result.status}`,
      };
      return this.detection;
    }
    this.detection = { ok: true, version: stdout.split('\n')[0] ?? '' };
    return this.detection;
  }

  start(input: AgentRunInput): Promise<AgentRunResult> {
    return this.run(input, 'new');
  }

  resume(_runId: string, _lastEventId: number, input: AgentRunInput): Promise<AgentRunResult> {
    return this.run(input, 'resume');
  }

  pid(runId: string): number | undefined {
    return this.children.get(runId)?.pid;
  }

  async cancel(runId: string): Promise<void> {
    this.cancels.get(runId)?.();
  }

  private identity(): CodexAppServerIdentity {
    return {
      deviceId: str(this.options.identity?.deviceId) ?? '',
      teamId: str(this.options.identity?.teamId) ?? '',
      accountRef: str(this.options.identity?.accountRef) ?? '',
      sessionKey: str(this.options.identity?.sessionKey) ?? '',
      cwd: normalizeAppServerCwd(this.options.cwd ?? process.cwd()),
    };
  }

  private run(input: AgentRunInput, mode: 'new' | 'resume'): Promise<AgentRunResult> {
    const identity = this.identity();
    const store =
      this.options.store ??
      new CodexAppServerSessionStore(this.options.stateDir ?? join(process.cwd(), '.daex-codex-app-server'));
    const resumeThreadId = str(this.options.resumeThreadId);
    if (mode === 'new') {
      store.assertRunFree(input.runId);
    } else {
      if (!resumeThreadId) {
        return Promise.reject(new CodexAppServerIdentityError('续接缺少上游 threadId，请重新绑定'));
      }
      store.assertResume(resumeThreadId, identity, input.runId);
    }

    const spec = this.buildSpec();
    const plan = planLaunch(
      spec.command,
      spec.args ?? [],
      this.options.resolveCommand ?? defaultResolveCommand,
    );
    const spawnOptions = {
      cwd: spec.cwd,
      env: { ...process.env, ...spec.env },
      stdio: ['pipe', 'pipe', 'pipe'] as Array<'pipe'>,
      detached: process.platform !== 'win32',
      windowsHide: true,
    };
    const child = this.options.spawnImpl
      ? this.options.spawnImpl(spec, spawnOptions)
      : spawn(plan.command, plan.args, spawnOptions);
    child.stdin?.on('error', () => undefined);
    this.children.set(input.runId, child);

    let settled = false;
    let threadId: string | undefined;
    let turnId: string | undefined;
    let reportedFailure: AppServerFailure | undefined;
    let stderr = '';
    const streamedItems = new Set<string>();
    /** 审批回复按请求身份缓存：重复请求幂等，不会被后到的请求改写。 */
    const approvalReplies = new Map<string, JsonRecord>();
    const grants = (this.options.approvalGrants ?? []).map((grant) => ({ grant, used: false }));
    let runGrantAvailable = grants.length === 0 && this.options.approvalDecision === 'accept';
    // turn/start 响应确认本轮 ID 后再判断先到的错误与终态归属。
    let pendingTurnNotifications: CodexAppServerMessage[] | undefined;
    let resolveResult: (result: AgentRunResult) => void = () => undefined;
    let rejectResult: (error: unknown) => void = () => undefined;
    const resultPromise = new Promise<AgentRunResult>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });

    const kill = (): void => {
      const killImpl = this.options.killImpl ?? killProcessTree;
      killImpl(child);
    };

    const finish = (result: AgentRunResult): void => {
      if (settled) return;
      settled = true;
      resolveResult(result);
    };

    const fail = (message: string, exitCode: number | null): void => {
      if (settled) return;
      const failure = reportedFailure ?? classifyAppServerFailure(message, stderr);
      input.emit({ type: 'error', payload: failure });
      input.emit({
        type: 'done',
        payload: {
          status: 'failed',
          exitCode,
          ...(failure.faultCode ? { faultCode: failure.faultCode } : {}),
          ...(failure.resetAt ? { resetAt: failure.resetAt } : {}),
        },
      });
      finish({
        exitCode,
        status: 'failed',
        errorCode: failure.code,
        errorMessage: failure.message,
        ...(failure.faultCode ? { faultCode: failure.faultCode } : {}),
        ...(failure.resetAt ? { resetAt: failure.resetAt } : {}),
      });
    };

    const handleNotification = (message: CodexAppServerMessage): void => {
      if (settled) return;
      if (
        !turnId &&
        (message.method === 'turn/completed' || message.method === 'turn/failed' || message.method === 'error')
      ) {
        pendingTurnNotifications?.push(message);
        return;
      }
      try {
        const mapped = mapAppServerNotification(message, {
          threadId,
          turnId,
          streamedItems,
          reportedFailure,
        });
        for (const event of mapped.events) input.emit(event);
        if (!mapped.terminal) {
          if (mapped.failure) reportedFailure = mapped.failure;
          return;
        }
        if (mapped.failure) {
          finish({
            exitCode: null,
            status: 'failed',
            errorCode: mapped.failure.code,
            errorMessage: mapped.failure.message,
            ...(mapped.failure.faultCode ? { faultCode: mapped.failure.faultCode } : {}),
            ...(mapped.failure.resetAt ? { resetAt: mapped.failure.resetAt } : {}),
          });
        } else if (mapped.terminal === 'interrupted') {
          finish({ exitCode: null, status: 'canceled', errorMessage: 'Codex 当前轮次已中断' });
        } else {
          finish({ exitCode: 0, status: 'succeeded' });
        }
        child.stdin?.end();
        const cleanup = setTimeout(() => {
          if (child.exitCode === null) kill();
        }, 500);
        cleanup.unref?.();
      } catch (error) {
        // 保留 RunService 对工具调用的策略拦截异常。
        settled = true;
        rejectResult(error);
        kill();
      }
    };

    const channel = new CodexAppServerChannel({
      requestTimeoutMs: this.options.requestTimeoutMs ?? 30_000,
      write: (line) => {
        child.stdin?.write(line);
      },
      onNotification: handleNotification,
      onServerRequest: (message) => {
        const method = message.method ?? '';
        if (settled) throw new Error('app-server 运行已结束');
        if (!APPROVAL_METHODS.has(method)) {
          throw new Error(`app-server 请求需要人工处理：${method}`);
        }
        const identity = approvalIdentity(message, input.runId);
        // 同一请求重复送达：返回首次决定，保证 JSON-RPC 幂等。
        const cached = approvalReplies.get(identity.key);
        if (cached) return cached;

        const params = message.params ?? {};
        const context: ApprovalDecisionContext = { runId: input.runId, identity };
        const matched = grants.find((entry) => !entry.used && approvalGrantMatches(entry.grant, context));
        let decision: 'accept' | 'reject' = 'reject';
        if (matched) {
          matched.used = true;
          decision = matched.grant.decision;
        } else if (grants.length === 0 && runGrantAvailable) {
          // 兼容旧配置：把运行级授权绑定到本轮第一个具体请求后消费。
          runGrantAvailable = false;
          decision = 'accept';
        }

        input.emit({
          type: 'approval_required',
          payload: {
            ...(identity.approvalId ? { approvalId: identity.approvalId } : {}),
            requestId: identity.requestId,
            method,
            decision,
            ...(identity.command ? { command: identity.command } : {}),
            ...(str(params['cwd']) ? { cwd: str(params['cwd']) } : {}),
            ...(errorMessage(params['reason']) ? { reason: errorMessage(params['reason']) } : {}),
            ...(threadId ? { upstreamSessionId: threadId } : {}),
          },
        });
        const available = Array.isArray(params['availableDecisions'])
          ? params['availableDecisions'].filter((item): item is string => typeof item === 'string')
          : [];
        const reply = codexAppServerApprovalResult(method, decision, available);
        approvalReplies.set(identity.key, reply);
        return reply;
      },
    });
    this.channels.set(input.runId, channel);

    child.stdout?.on('data', (chunk: Buffer | string) => {
      channel.feed(chunk.toString());
      input.heartbeat();
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString();
      input.heartbeat();
    });
    child.once('error', (error: Error) => {
      channel.flush();
      fail(error.message, null);
    });
    child.once('close', (code: number | null) => {
      channel.flush();
      // 最后一批 stdout 可能同时包含 turn/start 响应和该轮终态。
      queueMicrotask(() => fail(`app-server 进程退出（code=${code ?? 'null'}）`, code));
    });

    const onAbort = (): void => {
      void this.cancel(input.runId);
    };
    input.signal.addEventListener('abort', onAbort, { once: true });
    this.cancels.set(input.runId, () => {
      if (settled) return;
      input.emit({
        type: 'status',
        payload: { status: 'canceled', detail: 'codex turn canceled' },
      });
      input.emit({ type: 'done', payload: { status: 'canceled', exitCode: null } });
      if (turnId && threadId) {
        void channel
          .request(CODEX_APP_SERVER_METHODS.turnInterrupt, { threadId, turnId }, 2_000)
          .catch(() => undefined);
      }
      const killTimer = setTimeout(kill, 1_500);
      killTimer.unref?.();
      finish({ exitCode: null, signal: 'SIGTERM', status: 'canceled' });
    });

    void (async () => {
      try {
        await channel.request('initialize', {
          clientInfo: { name: 'daex', title: 'Daxe', version: '0.2.2' },
        });
        channel.notify('initialized', {});
        if (mode === 'resume' && resumeThreadId) {
          const response = await channel.request('thread/resume', {
            threadId: resumeThreadId,
            excludeTurns: false,
          });
          const resumedId = threadIdFrom(response) ?? resumeThreadId;
          if (resumedId !== resumeThreadId) {
            throw new Error('thread/resume 返回的 threadId 与请求不一致');
          }
          threadId = resumedId;
        } else {
          const response = await channel.request(
            'thread/start',
            codexAppServerThreadStartParams({
              cwd: identity.cwd,
              ...(this.options.model ? { model: this.options.model } : {}),
              ...(this.options.sandbox ? { sandbox: this.options.sandbox } : {}),
              ...(this.options.approval ? { approval: this.options.approval } : {}),
            }),
          );
          threadId = threadIdFrom(response);
          if (!threadId) throw new Error('thread/start 未返回 threadId');
          const now = new Date().toISOString();
          store.bind({
            ...identity,
            threadId,
            runIds: [input.runId],
            createdAt: now,
            updatedAt: now,
          });
        }
        input.emit({
          type: 'status',
          payload: {
            status: 'running',
            detail: `codex thread ${threadId}`.trim(),
            upstreamSessionId: threadId,
          },
        });
        pendingTurnNotifications = [];
        const turnResponse = await channel.request(
          'turn/start',
          codexAppServerTurnStartParams({ threadId, prompt: input.prompt }),
        );
        turnId = str(nested(turnResponse.result, 'turn')?.['id']);
        if (!turnId) throw new Error('turn/start 未返回 turnId');
        const notifications = pendingTurnNotifications;
        pendingTurnNotifications = undefined;
        for (const pending of notifications) handleNotification(pending);
      } catch (error) {
        if (!settled) {
          fail(error instanceof Error ? error.message : String(error), null);
          kill();
        }
      }
    })();

    return resultPromise.finally(() => {
      input.signal.removeEventListener('abort', onAbort);
      this.cancels.delete(input.runId);
      this.children.delete(input.runId);
      this.channels.delete(input.runId);
      channel.close();
    });
  }
}
