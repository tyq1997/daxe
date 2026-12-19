/**
 * TAN-11059：把 WorkBuddy CLI HTTP Beta 网关接入 Daxe 正常 RunService 执行路径。
 *
 * 边界：
 * - 会话身份仍由 C01 的 AgentConnectionService 在 RunService.start() 里核对；
 *   本执行器只消费已解析的 `upstreamSessionId`，不自行猜测原会话。
 * - 新会话走 Jobs：jobId/sessionId 通过 run 事件回写连接绑定。
 * - 原 Job 存活时，核对身份和 transcript 后走原 Job 的 reply。历史会话通过 ACP 加载和续接。
 * - 停止分两段：本地 stop 请求 + 指定 job 终态查询确认；没有确认就不发 stopped 回执。
 */
import {
  WorkBuddyGatewayError,
  WorkBuddyHttpAdapter,
  type GatewayTransport,
  type WorkBuddyAcpCapability,
  type WorkBuddyModelReadback,
} from '@daex/adapters';
import { RunServiceError } from './schemas.ts';
import type { RunExecutor, RunExecutorInput, RunExecutorResult } from './service.ts';

export interface WorkBuddyGatewayExecutorConfig {
  /** 网关地址或解析器；解析器可刷新，用于 --port 自动分配后的真实端口变化。 */
  baseUrl?: string | (() => string | Promise<string>);
  /** 凭据 provider；不接收字面 token，不写入仓库。 */
  token?: () => string | Promise<string>;
  transport?: GatewayTransport;
  /** ACP 模型/上下文档位探针；未注入时适配器标 unverified。 */
  acpProbe?: () => WorkBuddyAcpCapability | Promise<WorkBuddyAcpCapability>;
  /** 从 run 输入推导设备与账号引用（账号是 vault key id，不是密钥明文）。 */
  identity: (input: RunExecutorInput) => { deviceId: string; accountRef: string; cwd?: string };
  /** Job 终态轮询间隔；默认 800ms。 */
  pollMs?: number;
  /** 停止后查询目标 job 终态的确认窗口；默认 5000ms。 */
  stopConfirmMs?: number;
}

const TERMINAL_STATES = new Set(['done', 'failed', 'stopped']);

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!signal) { setTimeout(resolve, ms); return; }
    const abortSignal = signal;
    if (abortSignal.aborted) { reject(abortSignal.reason ?? new Error('aborted')); return; }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortSignal.reason ?? new Error('aborted'));
    };
    const timer = setTimeout(() => {
      abortSignal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    abortSignal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 上游 Job 详情的模型读回区分两种字段：
 *  - `model`: 可能是请求值的回显，不可信；仅凭它不能宣称模型已确认。
 *  - `actualModel`: 上游实际使用的模型，可信。
 * 两值同时存在且不一致时必须保留差异，不得用任一值确认成功。
 */
interface JobModelReadback {
  /** 请求回显字段（`model`），不可信。 */
  echo: string | null;
  /** 可信实际模型字段（`actualModel`）。 */
  actual: string | null;
  /** 两值同时存在且不一致。 */
  conflict: boolean;
}

function readModelField(detail: Record<string, unknown>, key: string): string | null {
  const value = detail[key];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function modelFromJob(detail: Record<string, unknown>): JobModelReadback {
  const echo = readModelField(detail, 'model');
  const actual = readModelField(detail, 'actualModel');
  return { echo, actual, conflict: Boolean(echo && actual && !sameModel(echo, actual)) };
}

type ModelEvidenceState = 'not-provided' | 'unverified' | 'confirmed' | 'mismatch' | 'conflict';

function sameModel(left: string, right: string): boolean {
  // WorkBuddy sends the CLI selector and the provider ID in different namespaces for Hy4 flash.
  const hy4FlashIds = ['hy4flash', 'hy4-flash'];
  return left === right || (hy4FlashIds.includes(left) && hy4FlashIds.includes(right));
}

function modelEvidenceState(requested: string | undefined, readback: JobModelReadback, associated = true): ModelEvidenceState {
  if (!requested) return 'not-provided';
  if (readback.conflict) return 'conflict';
  // 缺可信实际模型时保持 deferred，不能把请求回显当作上游实际值。
  if (!readback.actual) return 'unverified';
  if (!sameModel(readback.actual, requested)) return 'mismatch';
  return associated ? 'confirmed' : 'unverified';
}

function emitTurnModels(
  input: RunExecutorInput,
  models: WorkBuddyModelReadback[],
  sessionId: string,
  mode: 'new' | 'resume',
  source: 'job-transcript' | 'job-reply' | 'acp-prompt' = mode === 'new' ? 'job-transcript' : 'acp-prompt',
): void {
  const requested = input.model?.trim() || undefined;
  for (const model of models) {
    const { requestModelId: echo, responseModelId: actual } = model;
    const conflict = Boolean(echo && actual && !sameModel(echo, actual));
    input.emit('model', {
      ...model, runId: input.runId, sessionId, mode,
      source,
      requested: requested ?? null, upstream: actual, actual, echo, conflict,
      state: modelEvidenceState(requested, { actual, echo, conflict }, Boolean(model.modelRequestId)),
    });
  }
}

function errorCodeOf(error: unknown): string {
  if (error instanceof WorkBuddyGatewayError) return error.code;
  if (error instanceof RunServiceError) {
    const details = error.details as { code?: unknown } | undefined;
    return typeof details?.code === 'string' ? details.code : error.code;
  }
  return 'UNKNOWN';
}

/** 网关错误转成 RunServiceError，保留分类、可操作 action 与脱敏细节。 */
function toRunServiceError(error: unknown): RunServiceError {
  if (error instanceof RunServiceError) return error;
  if (error instanceof WorkBuddyGatewayError) {
    const details: Record<string, unknown> = { code: error.code, ...error.details };
    if (error.code === 'AUTH_REQUIRED' || error.code === 'AUTH_INVALID') {
      details.action = 'login';
    }
    if (
      error.code === 'SESSION_NOT_FOUND' ||
      error.code === 'SESSION_MISMATCH' ||
      error.code === 'ACP_UNAVAILABLE'
    ) {
      details.action = 'rebind';
      details.kind = 'rebind-required';
    }
    return new RunServiceError('VALIDATION_ERROR', error.message, details);
  }
  return new RunServiceError(
    'VALIDATION_ERROR',
    error instanceof Error ? error.message : String(error),
  );
}

/**
 * 先提交本地取消请求，再用「指定 job 的终态查询」确认远端是否真的停止。
 * - stop_requested：仅代表请求已提交，confirmed=false；
 * - stopped：只有 getJob(jobId) 回报 state=stopped 才写，confirmed=true + evidence；
 * - stop_failed / stop_unconfirmed：明确错误，绝不写 stopped。
 */
async function requestStopAndConfirm(
  adapter: WorkBuddyHttpAdapter,
  input: RunExecutorInput,
  jobId: string,
  reason: 'cancel' | 'timeout' | 'error',
  confirmMs: number,
): Promise<Record<string, unknown>> {
  try {
    const stopResult = await adapter.stop({ runId: input.runId, jobId });
    input.emit('job', {
      jobId, state: 'stop_requested', status: 'stopping', confirmed: false, reason, stopResult,
    });
  } catch (error) {
    const failure = toRunServiceError(error);
    const upstreamCode = errorCodeOf(error);
    input.emit('job', {
      jobId, state: 'stop_failed', status: 'stop-failed', confirmed: false, reason,
      errorCode: upstreamCode, message: failure.message.slice(0, 300),
    });
    throw new RunServiceError(
      'VALIDATION_ERROR',
      `停止请求失败（${upstreamCode}），未发出远端已停止回执：${failure.message}`,
      { code: 'STOP_FAILED', upstreamCode, jobId, reason, confirmed: false },
    );
  }

  const deadline = Date.now() + Math.max(50, confirmMs);
  let evidence: Record<string, unknown> = { checked: false };
  while (Date.now() < deadline) {
    try {
      const detail = await adapter.getJob(jobId);
      const state = typeof detail['state'] === 'string' ? detail['state'] : '';
      evidence = {
        state,
        status: typeof detail['status'] === 'string' ? detail['status'] : '',
        settled: detail['settled'] === true,
        at: new Date().toISOString(),
      };
      if (state === 'stopped') {
        input.emit('job', { jobId, state: 'stopped', status: 'stopped', confirmed: true, reason, evidence });
        return detail;
      }
      if (TERMINAL_STATES.has(state)) {
        input.emit('job', {
          jobId, state: 'stop_unconfirmed', status: 'terminal-other', confirmed: false, reason, evidence,
        });
        throw new RunServiceError(
          'VALIDATION_ERROR',
          `停止确认失败：目标 job 终态为 ${state}，不是远端停止`,
          { code: 'STOP_UNCONFIRMED', jobId, reason, evidence },
        );
      }
    } catch (error) {
      if (error instanceof RunServiceError && errorCodeOf(error) === 'STOP_UNCONFIRMED') throw error;
      const failure = toRunServiceError(error);
      input.emit('job', {
        jobId, state: 'stop_unconfirmed', confirmed: false, reason, evidence,
        errorCode: errorCodeOf(error), message: failure.message.slice(0, 300),
      });
      throw new RunServiceError(
        'VALIDATION_ERROR',
        `停止请求已提交，但无法回读目标 job 终态：${failure.message}`,
        { code: 'STOP_UNCONFIRMED', jobId, reason, evidence },
      );
    }
    await sleep(Math.min(200, Math.max(10, deadline - Date.now())));
  }
  input.emit('job', {
    jobId, state: 'stop_unconfirmed', status: 'unknown', confirmed: false, reason, evidence,
  });
  throw new RunServiceError(
    'VALIDATION_ERROR',
    '停止请求已提交，但目标 job 未在确认窗口内进入 stopped 终态',
    { code: 'STOP_UNCONFIRMED', jobId, reason, evidence },
  );
}

/** 把 Jobs 的终态与 transcript 转成 RunExecutorResult，并逐条 emit 事件回执。 */
export function createWorkBuddyGatewayExecutor(config: WorkBuddyGatewayExecutorConfig): RunExecutor {
  return async (input: RunExecutorInput): Promise<RunExecutorResult> => {
    const local = config.identity(input);
    if (!local.deviceId?.trim() || !local.accountRef?.trim()) {
      throw new RunServiceError(
        'VALIDATION_ERROR',
        'WorkBuddy 网关执行需要设备 ID 与账号引用（vault key id），请重新绑定会话',
        { kind: 'rebind-required', action: 'rebind' },
      );
    }
    const cwd = (local.cwd ?? input.workdir).trim();
    const adapter = new WorkBuddyHttpAdapter({
      ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
      ...(config.token ? { token: config.token } : {}),
      ...(config.transport ? { transport: config.transport } : {}),
      ...(config.acpProbe ? { acpProbe: config.acpProbe } : {}),
      localIdentity: () => ({ deviceId: local.deviceId, accountRef: local.accountRef, cwd }),
    });

    const mode = input.sessionMode ?? 'new';
    const identity = {
      agentId: input.agentId,
      platformId: 'workbuddy',
      deviceId: local.deviceId,
      accountRef: local.accountRef,
      cwd,
      sessionKey: input.runId,
    };

    if (mode === 'resume') {
      if (!input.upstreamSessionId) {
        throw new RunServiceError('VALIDATION_ERROR', '续接模式缺少上游会话 ID，请重新绑定原会话', {
          kind: 'rebind-required',
          action: 'rebind',
        });
      }
      const resumeIdentity = { ...identity, upstreamSessionId: input.upstreamSessionId };
      if (input.upstreamJobId) {
        try {
          const reply = await adapter.resumeLiveJob({
            identity: resumeIdentity, jobId: input.upstreamJobId, prompt: input.prompt,
            signal: input.signal, timeoutMs: input.timeoutMs, pollMs: config.pollMs,
          });
          if (reply) {
            const scope = {
              sessionId: reply.sessionId, conversationRequestId: reply.conversationRequestId, source: 'job-reply',
            } as const;
            input.emit('text', { ...scope, text: reply.output.slice(0, 20_000) });
            emitTurnModels(input, reply.models, reply.sessionId, 'resume', 'job-reply');
            if (!reply.models.length) {
              input.emit('model', {
                ...scope, runId: input.runId, mode: 'resume', requested: input.model?.trim() || null,
                actual: null, echo: null, upstream: null, state: 'unverified',
              });
            }
            input.emit('done', {
              ...scope, status: 'succeeded', mode: 'resume', state: 'done',
              originalJobId: input.upstreamJobId, settled: true,
            });
            return { exitCode: 0, status: 'succeeded', stdout: reply.output };
          }
        } catch (error) {
          if (!(error instanceof WorkBuddyGatewayError)) throw error;
          input.emit('error', { ...error.details, code: error.code, message: error.message, stage: 'job-reply' });
          if (error.code === 'JOB_REPLY_CANCELED') {
            return { exitCode: null, status: 'canceled', errorCode: error.code, errorMessage: error.message };
          }
          if (input.signal.aborted) throw toRunServiceError(error);
          return { exitCode: 1, status: 'failed', errorCode: error.code, errorMessage: error.message };
        }
      }
      let resumed;
      try {
        let progressCalls = 0;
        resumed = await adapter.acpResume({
          identity: resumeIdentity,
          prompt: input.prompt,
          ...(input.workBuddyOptions ? { model: input.model, effort: input.workBuddyOptions.effort } : {}),
          permission: input.workBuddyOptions?.permissionMode === 'plan' ? 'read-only'
            : input.workBuddyOptions?.permissionMode === 'acceptEdits' ? 'workspace-write' : undefined,
          signal: input.signal,
          onProgress: (event) => {
            if (event.kind !== 'tool') return;
            progressCalls += 1;
            // ACP 通知帧是原会话仍在产出工具/正文的证据；单独记为 tool_call，避免轮巡只看心跳。
            input.emit('tool_call', {
              callId: `workbuddy-acp:${progressCalls}`,
              name: 'workbuddy.acp.progress',
            });
          },
          onStage: (stage) => input.emit('status', {
            mode: 'resume', stage, targetSessionId: input.upstreamSessionId,
          }),
        });
      } catch (error) {
        if (error instanceof WorkBuddyGatewayError
          && ['ACP_SETUP_TIMEOUT', 'ACP_LOAD_TIMEOUT', 'ACP_PROMPT_TIMEOUT'].includes(error.code)) {
          input.emit('error', { code: error.code, message: error.message, ...error.details });
        }
        throw toRunServiceError(error);
      }
      // 只回读原 sessionId，不写 jobId：避免把「续接成功」伪装成新 Job 或覆盖原绑定。
      const canceled = resumed.status === 'canceled';
      const missingOutput = !canceled && !resumed.output;
      const status = missingOutput ? 'failed' : resumed.status;
      const missingOutputMessage = 'WorkBuddy ACP session/prompt 返回 end_turn，但未收到原会话本轮的助手正文';
      if (resumed.output) input.emit('text', {
        text: resumed.output.slice(0, 20_000), sessionId: resumed.sessionId, source: 'acp-prompt',
      });
      input.emit('status', {
        detail: canceled
          ? `ACP 原会话已确认，但 prompt 被取消（stopReason=${resumed.stopReason}）`
          : missingOutput ? missingOutputMessage : `ACP 已收到原会话的助手正文（stopReason=${resumed.stopReason}）`,
        sessionId: resumed.sessionId,
        mode: 'resume',
        loadSession: resumed.loadSession,
        confirmation: resumed.confirmation,
        stopReason: resumed.stopReason,
        status,
      });
      emitTurnModels(input, resumed.models, resumed.sessionId, 'resume');
      if (!resumed.models.length) {
        input.emit('model', {
          requested: input.model?.trim() || null,
          upstream: null, actual: null, echo: null, conflict: false,
          state: input.model?.trim() ? 'unverified' : 'not-provided',
          runId: input.runId, sessionId: resumed.sessionId, mode: 'resume', source: 'acp-prompt',
        });
      }
      if (missingOutput) {
        input.emit('error', {
          code: 'ACP_OUTPUT_MISSING', message: missingOutputMessage,
          stage: 'prompt', targetSessionId: resumed.sessionId, stopReason: resumed.stopReason,
        });
      }
      input.emit('done', {
        status,
        sessionId: resumed.sessionId,
        state: 'resumed',
        mode: 'resume',
        stopReason: resumed.stopReason,
      });
      if (canceled) {
        return {
          exitCode: null,
          status: 'canceled',
          errorCode: 'ACP_CANCELLED',
          stdout: resumed.output,
          stderr: `ACP session/prompt stopReason=${resumed.stopReason}`,
        };
      }
      if (missingOutput) {
        return { exitCode: 1, status: 'failed', errorCode: 'ACP_OUTPUT_MISSING', errorMessage: missingOutputMessage };
      }
      return {
        exitCode: 0,
        status: 'succeeded',
        stdout: resumed.output,
      };
    }

    const requestedModel = input.model?.trim() || undefined;
    let dispatched;
    try {
      dispatched = await adapter.dispatch({
        identity,
        prompt: input.prompt,
        runId: input.runId,
        mode: 'new',
        ...(requestedModel ? { model: requestedModel } : {}),
        permissionMode: 'bypassPermissions',
        ...input.workBuddyOptions,
        signal: input.signal,
      });
    } catch (error) {
      throw toRunServiceError(error);
    }

    const jobId = dispatched.jobId;
    // 真实 /jobs 响应只保证 id；sessionId 从 GET /jobs/:id 补齐后再回写连接绑定。
    const initial = await adapter.getJob(jobId).catch(() => ({} as Record<string, unknown>));
    const initialSessionId = typeof initial['sessionId'] === 'string'
      ? initial['sessionId']
      : dispatched.sessionId;
    input.emit('job', {
      jobId,
      sessionId: initialSessionId,
      state: 'working',
      status: String(initial['status'] ?? 'busy'),
      mode: dispatched.mode,
    });
    // 请求值 / 请求回显(echo) / 上游实际模型(actual) / 未提供 分开记录：
    // 只有可信 actualModel 与请求一致且不与 echo 冲突时才是 confirmed。
    const readback = modelFromJob(initial);
    input.emit('model', {
      requested: requestedModel ?? null,
      // upstream 保留兼容别名，语义为可信实际模型（不再取请求回显）。
      upstream: readback.actual,
      actual: readback.actual,
      echo: readback.echo,
      conflict: readback.conflict,
      state: modelEvidenceState(requestedModel, readback),
      jobId,
      sessionId: initialSessionId,
      mode: 'new',
      runId: input.runId,
      source: 'job-detail',
    });

    let lastState = '';
    let lastStatus = '';
    let terminal: Record<string, unknown> | null = null;
    const pollMs = Math.max(100, config.pollMs ?? 800);
    const confirmMs = config.stopConfirmMs ?? 5_000;
    const deadline = input.delegated && input.timeoutMs === 0 ? Infinity : Date.now() + Math.max(30_000, input.timeoutMs ?? 10 * 60_000);
    // TAN-11193：Job 轮询本身只是心跳。每 15 秒核对 transcript 是否有新帧，
    // 有新增才记 tool_call，用真实上游活动区分长编译和僵死 Job。
    let transcriptAt = 0;
    let transcriptUpdates = 0;
    let progressCalls = 0;
    try {
      while (Date.now() < deadline) {
        input.signal.throwIfAborted();
        const detail = await adapter.getJob(jobId);
        const observedSessionId = typeof detail['sessionId'] === 'string' ? detail['sessionId'] : dispatched.sessionId;
        const state = typeof detail['state'] === 'string' ? detail['state'] : '';
        const status = typeof detail['status'] === 'string' ? detail['status'] : '';
        if (state !== lastState || status !== lastStatus) {
          lastState = state;
          lastStatus = status;
          input.emit('status', {
            detail: `job ${jobId} state=${state || 'unknown'} status=${status || 'idle'}`,
            jobId,
            sessionId: initialSessionId ?? observedSessionId,
          });
        }
        if (Date.now() - transcriptAt >= 15_000) {
          transcriptAt = Date.now();
          try {
            const transcript = await adapter.getJobTranscript(jobId, input.signal);
            if (transcript.updates.length > transcriptUpdates) {
              transcriptUpdates = transcript.updates.length;
              progressCalls += 1;
              input.emit('tool_call', {
                callId: `workbuddy-job:${jobId}:${progressCalls}`,
                name: 'workbuddy.job.progress',
                arguments: { updates: transcriptUpdates },
              });
            }
          } catch {
            // transcript 读取失败不能影响 Job 终态；下一轮再核对。
          }
        }
        if (TERMINAL_STATES.has(state) || detail['settled'] === true) {
          terminal = detail;
          break;
        }
        await sleep(pollMs, input.signal);
      }
    } catch (error) {
      // 取消/异常只停本次 run 对应的 jobId；停止是否生效必须由目标 job 终态确认。
      if (input.signal.aborted || !terminal) {
        await requestStopAndConfirm(
          adapter, input, jobId, input.signal.aborted ? 'cancel' : 'error', confirmMs,
        );
      }
      throw error;
    }
    if (!terminal) {
      await requestStopAndConfirm(adapter, input, jobId, 'timeout', confirmMs);
      throw new RunServiceError('VALIDATION_ERROR', 'WorkBuddy Job 未在超时前进入终态', {
        code: 'REMOTE_TIMEOUT',
        jobId,
      });
    }

    const finalSessionId = typeof terminal['sessionId'] === 'string'
      ? terminal['sessionId']
      : initialSessionId;
    if (initialSessionId && finalSessionId !== initialSessionId) {
      throw toRunServiceError(new WorkBuddyGatewayError('SESSION_MISMATCH', 'WorkBuddy Job 终态报告了不同的会话 ID'));
    }
    const terminalReadback = modelFromJob(terminal);
    if (terminalReadback.actual || terminalReadback.echo) {
      input.emit('model', {
        requested: requestedModel ?? null,
        upstream: terminalReadback.actual,
        actual: terminalReadback.actual,
        echo: terminalReadback.echo,
        conflict: terminalReadback.conflict,
        state: modelEvidenceState(requestedModel, terminalReadback),
        jobId,
        sessionId: finalSessionId,
        mode: 'new-terminal',
        runId: input.runId,
        source: 'job-detail',
      });
    }
    let transcript = '';
    let transcriptError: string | null = null;
    if (finalSessionId) {
      try {
        const turn = await adapter.getJobTurn(jobId, finalSessionId, input.prompt, input.signal);
        transcript = turn.output;
        emitTurnModels(input, turn.models, finalSessionId, 'new');
      } catch (error) {
        transcriptError = errorCodeOf(error);
      }
    } else {
      transcriptError = 'SESSION_MISMATCH';
    }
    if (transcript) input.emit('text', { text: transcript.slice(0, 20_000), sessionId: finalSessionId, source: 'job-transcript' });

    const finalState = String(terminal['state'] ?? '');
    const hasOutput = Boolean(transcript);
    input.emit('done', {
      status: finalState === 'done' && hasOutput ? 'succeeded' : finalState === 'stopped' ? 'canceled' : 'failed',
      jobId,
      sessionId: finalSessionId,
      state: finalState,
    });

    if (finalState === 'stopped') {
      return { exitCode: null, status: 'canceled', errorCode: 'CANCELED', stdout: transcript };
    }
    if (finalState !== 'done') {
      return {
        exitCode: 1,
        status: 'failed',
        errorCode: 'JOB_FAILED',
        stderr: String(terminal['error'] ?? terminal['errorMessage'] ?? 'job failed'),
        stdout: transcript,
      };
    }
    if (!hasOutput) {
      return {
        exitCode: 1, status: 'failed', errorCode: 'JOB_OUTPUT_MISSING',
        errorMessage: `WorkBuddy Job 已结束，未能读取助手正文${transcriptError ? `（${transcriptError}）` : ''}`,
      };
    }
    return { exitCode: 0, status: 'succeeded', stdout: transcript };
  };
}
