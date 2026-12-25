/**
 * AND-17：PC 侧云端会话桥接客户端。
 *
 * 只使用设备凭据（`x-daex-device-token`）与云端交谈，不读取手机 JWT：
 * - `bindThread` 把本机 DSH / WorkBuddy / 桌面 chat 线程幂等映射到云端会话；
 * - `sync` 只上传用户可见的 prompt/reply，不回传系统提示或工具原始输出；
 * - `claim` 领取指定电脑/智能体的回合，`running/delta/final` 回传增量与结果；
 * - 已处于 running 的回合只交给 `resume` 观察结果，绝不重新触发原生模型。
 */
import type { CloudNativeAgentKind } from './cloud-agent-kinds.ts';

export interface CloudBridgeThread {
  id: string;
  teamId: string;
  title: string;
  targetDeviceId: string;
  agentId: string;
  [key: string]: unknown;
}

export interface CloudBridgeNativeThread {
  threadId: string;
  deviceId: string;
  agentId: string;
  agentKind: string;
  nativeThreadId: string;
  [key: string]: unknown;
}

export interface CloudBridgeBindResult {
  thread: CloudBridgeThread;
  native: CloudBridgeNativeThread;
  created: boolean;
}

export interface CloudBridgeBindOptions {
  teamId: string;
  /** 缺省使用客户端构造时的 agentId / agentKind。 */
  agentId?: string;
  agentKind?: CloudNativeAgentKind;
  nativeThreadId: string;
  threadId?: string;
  clientThreadId?: string;
  title?: string;
  projectId?: string | null;
  issueId?: string | null;
  model?: string;
}

export interface CloudBridgeSyncTurn {
  live?: boolean;
  createdAt?: string;
  clientMessageId: string;
  prompt: string;
  reply?: string;
  replyId?: string;
  cloudTurnId?: string;
}

export interface CloudBridgeSyncResult {
  liveTurnId?: string;
  accepted: number;
  duplicates: number;
  skipped: number;
  cursor: number;
}

export interface CloudBridgeTranscriptMessage {
  id: string;
  role: string;
  content: string;
  cloudTurnId?: string;
}

/**
 * 原生线程历史 → 上行回合。
 * 只保留 user 与紧随其后的 assistant 可见文本；system/tool/未知角色直接丢弃，
 * 因此系统提示和工具原始输出没有机会进入 `sync` 请求体。
 */
export function toSyncTurns(
  messages: readonly CloudBridgeTranscriptMessage[],
): CloudBridgeSyncTurn[] {
  const turns: CloudBridgeSyncTurn[] = [];
  let current: CloudBridgeSyncTurn | null = null;
  const flush = () => {
    if (current) turns.push(current);
    current = null;
  };
  for (const message of messages) {
    if (message.role === 'user') {
      flush();
      current = {
        clientMessageId: message.id,
        prompt: message.content,
        ...(message.cloudTurnId ? { cloudTurnId: message.cloudTurnId } : {}),
      };
      continue;
    }
    if (message.role === 'assistant' && current) {
      current.reply = current.reply ? `${current.reply}\n${message.content}` : message.content;
      current.replyId = message.id;
    }
  }
  flush();
  return turns;
}

export interface CloudBridgeTurn {
  id: string;
  threadId: string;
  clientMessageId: string;
  status: 'accepted' | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  targetDeviceId: string;
  agentId: string;
  model: string | null;
}

export interface CloudBridgeClaimItem {
  turn: CloudBridgeTurn;
  /** TAN-11182：云端线程所属团队；旧服务端可能省略。 */
  teamId?: string;
  threadId: string;
  clientMessageId: string;
  prompt: string;
  attachments?: Array<{ id: string; name: string; type: string; size: number; sha256: string }>;
  effort?: string;
  permission?: 'read-only' | 'workspace-write' | 'danger-full-access';
  model: string | null;
  agentId: string;
  nativeThreadId: string | null;
  agentKind: string;
  resume: boolean;
  claimId: string;
  expiresAt: string;
}

export interface CloudBridgeClaimResult {
  items: CloudBridgeClaimItem[];
  claimExpiresAt: string;
  nextPollMs: number;
}

export class CloudBridgeHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;
  readonly retryAfterMs?: number;

  constructor(status: number, code: string, message: string, details?: unknown, retryAfterMs?: number) {
    super(message);
    this.retryAfterMs = retryAfterMs;
    this.name = 'CloudBridgeHttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface CloudChatBridgeClientOptions {
  baseUrl: string;
  deviceToken: string;
  agentId: string;
  agentKind: CloudNativeAgentKind;
  /** 同一桥进程内稳定；重连时用它续租与回读同一批回合。 */
  claimId: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export class CloudChatBridgeClient {
  readonly baseUrl: string;
  readonly deviceToken: string;
  readonly agentId: string;
  readonly agentKind: CloudChatBridgeClientOptions['agentKind'];
  readonly claimId: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: CloudChatBridgeClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.deviceToken = options.deviceToken;
    this.agentId = options.agentId;
    this.agentKind = options.agentKind;
    this.claimId = options.claimId;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  private async post<T>(path: string, body: Record<string, unknown>): Promise<T> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        'x-daex-device-token': this.deviceToken,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok) {
      const error = (
        payload as { error?: { code?: unknown; message?: unknown; details?: unknown } }
      )?.error;
      throw new CloudBridgeHttpError(
        response.status,
        typeof error?.code === 'string' ? error.code : 'HTTP_ERROR',
        typeof error?.message === 'string' ? error.message : `桥接请求失败：${response.status}`,
        error?.details,
        response.status === 429 ? Number(response.headers?.get?.('retry-after')) * 1000 : undefined,
      );
    }
    return payload as T;
  }

  bindThread(options: CloudBridgeBindOptions): Promise<CloudBridgeBindResult> {
    return this.post('/api/chat/cloud/bridge/threads', {
      ...options,
      agentId: this.agentId,
      agentKind: options.agentKind ?? this.agentKind,
    });
  }

  syncVisibility(teamId: string, items: { nativeThreadId: string; archived: boolean }[]): Promise<{ changed: number }> {
    return this.post('/api/chat/cloud/bridge/visibility', { teamId, agentId: this.agentId, items });
  }

  sync(
    threadId: string,
    nativeThreadId: string,
    turns: readonly CloudBridgeSyncTurn[],
  ): Promise<CloudBridgeSyncResult> {
    return this.post('/api/chat/cloud/bridge/sync', {
      agentId: this.agentId,
      threadId,
      nativeThreadId,
      turns,
    });
  }

  claim(limit = 10, teamId?: string): Promise<CloudBridgeClaimResult> {
    return this.post('/api/chat/cloud/bridge/claim', {
      agentId: this.agentId,
      claimId: this.claimId,
      teamId,
      limit,
    });
  }

  heartbeat(): Promise<{ renewed: number; expiresAt: string }> {
    return this.post('/api/chat/cloud/bridge/claims/heartbeat', {
      agentId: this.agentId,
      claimId: this.claimId,
    });
  }

  /** TAN-11182：执行期间观察回合状态（取消传播）；不要求已绑定原生线程。 */
  observe(turnId: string): Promise<{ turn: CloudBridgeTurn }> {
    return this.post(`/api/chat/cloud/bridge/turns/${encodeURIComponent(turnId)}/observe`, {
      agentId: this.agentId,
    });
  }

  async running(turnId: string, nativeThreadId: string): Promise<void> {
    await this.post(`/api/chat/cloud/bridge/turns/${encodeURIComponent(turnId)}/running`, {
      agentId: this.agentId,
      nativeThreadId,
      claimId: this.claimId,
    });
  }

  async delta(turnId: string, nativeThreadId: string, delta: string, index: number): Promise<void> {
    await this.post(`/api/chat/cloud/bridge/turns/${encodeURIComponent(turnId)}/delta`, {
      agentId: this.agentId,
      nativeThreadId,
      delta,
      index,
    });
  }

  async final(
    turnId: string,
    nativeThreadId: string,
    content: string,
    finishReason: 'stop' | 'length' | 'cancelled' = 'stop',
  ): Promise<void> {
    await this.post(`/api/chat/cloud/bridge/turns/${encodeURIComponent(turnId)}/final`, {
      agentId: this.agentId,
      nativeThreadId,
      content,
      finishReason,
    });
  }

  async failed(
    turnId: string,
    nativeThreadId: string | undefined,
    code: string,
    message: string,
    retryable = false,
  ): Promise<void> {
    await this.post(`/api/chat/cloud/bridge/turns/${encodeURIComponent(turnId)}/failed`, {
      agentId: this.agentId,
      ...(nativeThreadId ? { nativeThreadId } : {}),
      code,
      message,
      retryable,
    });
  }

  private async get<T>(path: string): Promise<T> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: 'GET',
      redirect: 'error',
      headers: {
        'x-daex-device-token': this.deviceToken,
      },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok) {
      const error = (
        payload as { error?: { code?: unknown; message?: unknown; details?: unknown } }
      )?.error;
      throw new CloudBridgeHttpError(
        response.status,
        typeof error?.code === 'string' ? error.code : 'HTTP_ERROR',
        typeof error?.message === 'string' ? error.message : `桥接请求失败：${response.status}`,
        error?.details,
        response.status === 429 ? Number(response.headers?.get?.('retry-after')) * 1000 : undefined,
      );
    }
    return payload as T;
  }

  downloadUpload(
    uploadId: string,
    threadId: string,
  ): Promise<{ file: { id: string; name: string; type: string; size: number; sha256: string; dataBase64: string } }> {
    const query = new URLSearchParams({ threadId, agentId: this.agentId });
    return this.get(`/api/chat/cloud/bridge/uploads/${encodeURIComponent(uploadId)}?${query.toString()}`);
  }

  ack(turnId: string): Promise<{ turnId: string; acknowledged: true }> {
    return this.post(`/api/chat/cloud/bridge/turns/${encodeURIComponent(turnId)}/ack`, {
      agentId: this.agentId,
      claimId: this.claimId,
    });
  }
}

export interface CloudBridgeRunInput {
  item: CloudBridgeClaimItem;
  nativeThreadId: string;
  onDelta: (delta: string) => Promise<void>;
  /** 桥进程关闭或手机取消时触发，适配器必须中止原生 CLI。 */
  signal: AbortSignal;
  /** 适配器在首个原生会话建立时回调；用于手机首发期间延迟绑定。 */
  onNativeThread?: (nativeThreadId: string) => Promise<void>;
  /** 按需拉取手机端上传到云端的附件。 */
  downloadAttachment?: (uploadId: string) => Promise<{ name: string; base64: string }>;
}

export interface CloudBridgeRunner {
  readonly teamId?: string;
  /**
   * 无法预建线程的适配器（如 Antigravity CLI）允许先执行，
   * 在首个原生会话回调时再绑定；默认 false 仍拒绝未绑定执行。
   */
  readonly canStartWithoutThread?: boolean;
  /** 手机先发起时仅预建空线程，确认云端绑定后才能发送提示。 */
  createThread?(item: CloudBridgeClaimItem): Promise<{ teamId: string; nativeThreadId: string }>;
  /** 首次执行：只应由 claimed 且 resume=false 的回合调用。 */
  run(input: CloudBridgeRunInput): Promise<{
    content: string;
    finishReason?: 'stop' | 'length';
    /** 延迟绑定适配器在回合结束时返回的原生线程。 */
    nativeThreadId?: string;
  }>;
  /** 断线/进程重启后观察原回合；返回已有结果，绝不重新发送 prompt。 */
  resume?(input: Omit<CloudBridgeRunInput, 'onDelta'>): Promise<{ content: string } | null>;
}

export interface CloudBridgeRunSummary {
  executed: number;
  resumed: number;
  failed: number;
  cancelled?: number;
}

/** 适配器/桥业务错误：保留可读 code，供云端 turn.failed 直接展示。 */
export class CloudBridgeRunError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = 'CloudBridgeRunError';
    this.code = code;
    this.retryable = retryable;
  }
}

export interface CloudBridgeRunOptions {
  /** 桥进程生命周期信号；关闭时中止原生执行并保留 running 供下次续接。 */
  signal?: AbortSignal;
  /** 取消观察间隔；缺省 1500ms，0 表示关闭。 */
  cancelPollMs?: number;
}

function reportFailure(error: unknown): { code: string; message: string; retryable: boolean } {
  if (error instanceof CloudBridgeRunError) {
    return { code: error.code, message: error.message, retryable: error.retryable };
  }
  const message = (error instanceof Error ? error.message : String(error))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
  return {
    code: 'NATIVE_TURN_FAILED',
    message: message || '本机智能体回合执行失败',
    retryable: false,
  };
}

/**
 * 消费一轮 claim：
 * - resume 回合只交给 `resume`，没有结果就保持 running 等下次；
 * - 新回合先绑定（可预建或延迟绑定）并上报 running，再按原生增量上报 delta；
 * - 手机取消通过 observe 轮询转成 AbortSignal，取消不写 final/failed；
 * - 单回合异常只回传 failed，不阻断同一轮里的其它适配器回合。
 */
export async function runClaimedTurns(
  client: CloudChatBridgeClient,
  result: CloudBridgeClaimResult,
  runner: CloudBridgeRunner,
  options: CloudBridgeRunOptions = {},
): Promise<CloudBridgeRunSummary> {
  let executed = 0;
  let resumed = 0;
  let failed = 0;
  let cancelledCount = 0;
  for (const item of result.items) {
    const lifetime = options.signal;
    if (lifetime?.aborted) break;
    const turnController = new AbortController();
    const forwardAbort = () => turnController.abort(lifetime?.reason);
    lifetime?.addEventListener('abort', forwardAbort, { once: true });
    let cancelledByCloud = false;
    let stopWatch = () => undefined;
    let boundThreadId = item.nativeThreadId;
    let bound = Boolean(boundThreadId);
    let deltaIndex = 0;
    let bufferedDeltas: string[] = [];

    const emitDelta = async (delta: string): Promise<void> => {
      if (!bound) {
        bufferedDeltas.push(delta);
        return;
      }
      await client.delta(item.turn.id, boundThreadId!, delta, deltaIndex);
      deltaIndex += 1;
    };

    const bindNative = async (nativeThreadId: string, teamId?: string): Promise<void> => {
      if (bound) {
        if (boundThreadId !== nativeThreadId) {
          throw new CloudBridgeRunError(
            'NATIVE_THREAD_MISMATCH',
            '原生会话与已绑定线程不一致，拒绝重开线程',
          );
        }
        return;
      }
      const bindingTeam = teamId || item.teamId || runner.teamId;
      if (!bindingTeam) throw new CloudBridgeRunError('NATIVE_THREAD_NOT_BOUND', '缺少云端团队，无法绑定原生线程');
      const confirmation = await client.bindThread({
        teamId: bindingTeam,
        agentId: client.agentId,
        agentKind: item.agentKind as CloudNativeAgentKind,
        nativeThreadId,
        threadId: item.threadId,
      });
      if (
        confirmation.thread.id !== item.threadId ||
        confirmation.thread.teamId !== bindingTeam ||
        confirmation.native.agentId !== client.agentId ||
        confirmation.native.nativeThreadId !== nativeThreadId
      ) {
        throw new CloudBridgeRunError('NATIVE_THREAD_MISMATCH', '云端返回的原线程与绑定请求不匹配');
      }
      boundThreadId = nativeThreadId;
      bound = true;
      await client.running(item.turn.id, nativeThreadId);
      for (const delta of bufferedDeltas) {
        await client.delta(item.turn.id, nativeThreadId, delta, deltaIndex);
        deltaIndex += 1;
      }
      bufferedDeltas = [];
    };

    const pollMs = options.cancelPollMs ?? 1_500;
    if (pollMs > 0) {
      let stopped = false;
      let inFlight = false;
      const timer = setInterval(() => {
        if (stopped || inFlight) return;
        inFlight = true;
        void client
          .observe(item.turn.id)
          .then(({ turn }) => {
            if (turn.status === 'cancelled') {
              cancelledByCloud = true;
              turnController.abort(new Error('用户已取消该云端回合'));
            }
            if (turn.status === 'cancelled' || turn.status === 'completed' || turn.status === 'failed') {
              stopWatch();
            }
          })
          .catch(() => undefined)
          .finally(() => {
            inFlight = false;
          });
      }, pollMs);
      timer.unref?.();
      stopWatch = () => {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
      };
    }

    try {
      if (item.resume) {
        if (!boundThreadId) {
          throw new CloudBridgeRunError(
            'NATIVE_THREAD_NOT_BOUND',
            `会话 ${item.threadId} 尚未绑定本机原线程，拒绝续接`,
          );
        }
        const observed = await runner.resume?.({
          item,
          nativeThreadId: boundThreadId,
          signal: turnController.signal,
        });
        if (!observed) continue;
        await client.final(item.turn.id, boundThreadId, observed.content);
        resumed += 1;
        continue;
      }

      if (!bound && runner.createThread) {
        const prepared = await runner.createThread(item);
        await bindNative(prepared.nativeThreadId, prepared.teamId);
      } else if (!bound && runner.canStartWithoutThread !== true) {
        throw new CloudBridgeRunError(
          'NATIVE_THREAD_NOT_BOUND',
          `会话 ${item.threadId} 尚未绑定本机原线程，拒绝执行`,
        );
      }
      if (bound) await client.running(item.turn.id, boundThreadId!);
      const answer = await runner.run({
        item,
        nativeThreadId: boundThreadId ?? '',
        signal: turnController.signal,
        onNativeThread: (nativeThreadId) => bindNative(nativeThreadId, item.teamId),
        onDelta: emitDelta,
        downloadAttachment: async (uploadId) => {
          const { file } = await client.downloadUpload(uploadId, item.threadId);
          return { name: file.name, base64: file.dataBase64 };
        },
      });
      if (!bound) {
        if (!answer.nativeThreadId) {
          throw new CloudBridgeRunError(
            'NATIVE_THREAD_NOT_BOUND',
            '原生会话已结束但没有返回可续接的线程，拒绝写入最终回复',
          );
        }
        await bindNative(answer.nativeThreadId, item.teamId);
      }
      await client.final(
        item.turn.id,
        boundThreadId!,
        answer.content,
        answer.finishReason ?? 'stop',
      );
      executed += 1;
    } catch (error) {
      if (lifetime?.aborted) break;
      if (cancelledByCloud || turnController.signal.aborted) {
        cancelledCount += 1;
        continue;
      }
      failed += 1;
      const failure = reportFailure(error);
      await client
        .failed(item.turn.id, boundThreadId ?? undefined, failure.code, failure.message, failure.retryable)
        .catch(() => undefined);
    } finally {
      stopWatch();
      lifetime?.removeEventListener('abort', forwardAbort);
    }
  }
  return {
    executed,
    resumed,
    failed,
    ...(cancelledCount > 0 ? { cancelled: cancelledCount } : {}),
  };
}
