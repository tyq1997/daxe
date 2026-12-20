/**
 * TAN-11059：WorkBuddy Code CLI HTTP Beta 的可注入网关契约。
 *
 * 事实来源（2026-12-05 核对）：
 * - 官方 CLI HTTP API Beta：https://www.workbuddy.cn/docs/cli/http-api
 * - 官方 ACP 文档：https://www.workbuddy.cn/docs/cli/acp
 * - 启动方式：`codebuddy --serve --port <n>`；`--port` 缺省为自动分配（端口会变化）。
 * - 授权网关：`--serve` 默认密码认证；`X-CodeBuddy-Request: 1` + `Authorization: Bearer <token>`。
 * - Jobs：`POST /api/v1/jobs`（prompt/cwd/model/effort）；实测 sourceSessionId 被忽略，续接改走 ACP session/load、
 *   `GET /api/v1/jobs/:id`、`POST /api/v1/jobs/:id/stop`、`GET /api/v1/jobs/events`。
 *
 * 边界：本模块只定义契约与本机路径；**不内置任何凭据，也不声称已连通**。
 * 本机核对结果：仅安装 WorkBuddy 桌面端 5.11.3.0，`codebuddy` CLI 不在 PATH，
 * 真实连通需先安装/授权 WorkBuddy Code CLI 并启动 `--serve` 网关（见验收报告）。
 */
import { setTimeout as delay } from 'node:timers/promises';
import type { NativeChatTurn } from './codex-chat.ts';
import { acpModelSettings, acpSelect } from './acp-model-options.ts';
import { parseSseStream, safeJson } from './coze-sse.ts';

export const WORKBUDDY_CLI_HTTP_BETA = {
  upstream: 'WorkBuddy Code CLI',
  command: 'codebuddy',
  docs: 'https://www.workbuddy.cn/docs/cli/http-api',
  beta: true,
  desktopVersionChecked: '5.11.3.0',
  localCliDetected: false,
  requiredFlags: ['--serve'],
  authHeader: 'X-CodeBuddy-Request',
  authHeaderValue: '1',
} as const;

export const WORKBUDDY_GATEWAY_ERROR_CODES = [
  // 官方 /api/v1/* 错误码
  'AUTH_REQUIRED',
  'AUTH_INVALID',
  'AUTH_RATE_LIMITED',
  'RATE_LIMITED',
  'BAD_REQUEST',
  'NOT_FOUND',
  'INTERNAL_ERROR',
  'SESSION_NOT_FOUND',
  'JOB_NOT_FOUND',
  'RUN_NOT_FOUND',
  'TERMINAL_NOT_FOUND',
  'PROCESS_NOT_FOUND',
  'PATH_REQUIRED',
  'PATH_NOT_DIRECTORY',
  'INSUFFICIENT_STORAGE',
  'PLATFORM_UNSUPPORTED',
  'SIGNATURE_INVALID',
  'SESSION_DELETE_CURRENT',
  // 适配器本地判定（上游无对应码）
  'BUSY',
  'CONCURRENCY_LIMIT',
  'PORT_CHANGED',
  'DISCONNECTED',
  'IDENTITY_MISMATCH',
  'NETWORK_ERROR',
  // ACP 会话续接的本地判定（上游无对应 REST 错误码）
  'ACP_UNAVAILABLE',
  'SESSION_MISMATCH',
  // R3：ACP 响应必须按本次 JSON-RPC id 确认；协议层取消与真实成功分开回报。
  'ACP_INVALID_RESPONSE',
  'ACP_CANCELLED',
  'ACP_SETUP_TIMEOUT',
  'ACP_LOAD_TIMEOUT',
  'ACP_PROMPT_TIMEOUT',
  'JOB_REPLY_TIMEOUT',
  'JOB_REPLY_UNCERTAIN',
  'JOB_REPLY_FAILED',
  'JOB_REPLY_CANCELED',
  'JOB_REPLY_CORRELATION',
  'JOB_REPLY_OUTPUT_MISSING',
  // TAN-11085：WorkBuddy 开放平台（云）新增分类。沿用同一错误类型，调用方无需另建一套。
  'CLOUD_DISABLED',
  'CLOUD_CONFIG_INVALID',
  'CLOUD_STATE_MISMATCH',
  'CLOUD_STATE_EXPIRED',
  'CLOUD_CONSENT_CANCELED',
  'CLOUD_SCOPE_INSUFFICIENT',
  'CLOUD_TOKEN_EXPIRED',
  'CLOUD_REFRESH_EXPIRED',
  'CLOUD_REVOKED',
  'CLOUD_ACP_TICKET_MISSING',
  'CLOUD_ACP_CONNECTION_MISSING',
  'CLOUD_STREAM_INTERRUPTED',
  'CLOUD_TASK_FAILED',
  // TAN-11085 复审：ACP 正常结束之外的 stopReason 不能被当成成功。
  'CLOUD_ACP_REFUSED',
  'CLOUD_ACP_LIMIT_REACHED',
  'CLOUD_ACP_STOP_REASON_UNKNOWN',
] as const;

export type WorkBuddyGatewayErrorCode = (typeof WORKBUDDY_GATEWAY_ERROR_CODES)[number];

/** 错误只携带分类、可操作说明与脱敏细节；details 不得放 token/JWT/密钥。 */
export class WorkBuddyGatewayError extends Error {
  readonly code: WorkBuddyGatewayErrorCode;
  readonly status: number | null;
  readonly details: Record<string, unknown>;

  constructor(
    code: WorkBuddyGatewayErrorCode,
    message: string,
    options: { status?: number; details?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.name = 'WorkBuddyGatewayError';
    this.code = code;
    this.status = options.status ?? null;
    this.details = options.details ?? {};
  }
}

const OFFICIAL_CODES = new Set<string>(WORKBUDDY_GATEWAY_ERROR_CODES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

let acpRequestSeq = 0;

/** ACP over HTTP 可能直接返回 JSON，也可能把多帧塞进 SSE 的 data: 行。 */
function acpFrames(body: unknown): Record<string, unknown>[] {
  const raw: unknown[] = [];
  if (Array.isArray(body)) {
    raw.push(...body);
  } else if (isRecord(body)) {
    if (typeof body['message'] === 'string') {
      for (const line of body['message'].split('\n')) {
        if (!line.startsWith('data:')) continue;
        try {
          raw.push(JSON.parse(line.slice(5).trim()) as unknown);
        } catch {
          // 忽略非 JSON 心跳帧。
        }
      }
    }
    raw.push(body);
    if (isRecord(body['data'])) raw.push(body['data']);
  }
  return raw.filter(
    (frame): frame is Record<string, unknown> =>
      isRecord(frame) &&
      ('id' in frame || 'method' in frame || 'result' in frame || 'error' in frame),
  );
}

function nonempty(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export interface WorkBuddyModelReadback {
  conversationRequestId: string | null;
  modelRequestId: string | null;
  requestModelId: string | null;
  responseModelId: string | null;
}

interface WorkBuddyTurn {
  output: string;
  models: WorkBuddyModelReadback[];
}

interface LiveJobReplyInput {
  identity: WorkBuddyDispatchIdentity;
  jobId: string;
  prompt: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  pollMs?: number;
}

interface LiveJobReplyResult extends WorkBuddyTurn {
  sessionId: string;
  conversationRequestId: string;
}

type ReplyReplay =
  | { state: 'boundary-missing' | 'awaiting-user' | 'unattributed-user' | 'out-of-order' | 'prompt-mismatch'; turn?: never }
  | { state: 'matched'; turn: Omit<LiveJobReplyResult, 'sessionId'> };

const activeJobReplies = new Set<string>();
// At most four facts (call, requested model, response model, pair) per update in a 1000-update Jobs replay.
const MAX_REPLY_MODEL_FACTS = 4_000;

function updateForSession(raw: unknown, sessionId: string): Record<string, unknown>[] {
  if (!isRecord(raw)) return [];
  if (raw['method'] === 'session/update') {
    const params = raw['params'];
    return isRecord(params) && params['sessionId'] === sessionId && isRecord(params['update'])
      ? [params['update']] : [];
  }
  if (raw['sessionId'] !== undefined && raw['sessionId'] !== sessionId) return [];
  return [isRecord(raw['update']) ? raw['update'] : raw];
}

function updateMeta(update: Record<string, unknown>): Record<string, unknown> {
  return isRecord(update['_meta']) ? update['_meta'] : {};
}

function updateText(update: Record<string, unknown>): string {
  const content = update['content'];
  if (isRecord(content)) {
    return (content['type'] === undefined || content['type'] === 'text') && typeof content['text'] === 'string'
      ? content['text'] : '';
  }
  return typeof update['text'] === 'string' ? update['text'] : '';
}

function conversationOf(update: Record<string, unknown>): string | null {
  return nonempty(updateMeta(update)['codebuddy.ai/conversationRequestId']);
}

function messageOf(update: Record<string, unknown>): string | null {
  return nonempty(update['messageId']) ?? nonempty(updateMeta(update)['codebuddy.ai/messageId']);
}

function modelRequestOf(update: Record<string, unknown>): string | null {
  return nonempty(updateMeta(update)['codebuddy.ai/modelRequestId']);
}

function replayKey(update: Record<string, unknown>): string {
  return JSON.stringify([update['sessionUpdate'], conversationOf(update), messageOf(update),
    modelRequestOf(update), updateText(update)]);
}

function replyBoundary(updates: Record<string, unknown>[]) {
  const anchor = updates.filter((update) => conversationOf(update) && (messageOf(update) || updateText(update))).at(-1);
  if (!anchor) {
    throw new WorkBuddyGatewayError('JOB_REPLY_CORRELATION', '原会话 transcript 缺少可核对的轮次边界');
  }
  return {
    key: replayKey(anchor),
    conversations: new Set(updates.map(conversationOf).filter(Boolean)),
    messages: new Set(updates.map(messageOf).filter(Boolean)),
    modelRequests: new Set(updates.map(modelRequestOf).filter(Boolean)),
  };
}

function readJobReply(
  updates: Record<string, unknown>[],
  boundary: ReturnType<typeof replyBoundary>,
  prompt: string,
): ReplyReplay {
  const anchorIndex = updates.map(replayKey).lastIndexOf(boundary.key);
  if (anchorIndex < 0) return { state: 'boundary-missing' };
  const suffix = updates.slice(anchorIndex + 1);
  const fresh = suffix.filter((update) => !boundary.conversations.has(conversationOf(update)));
  const userIndex = fresh.findIndex((update) => update['sessionUpdate'] === 'user_message_chunk');
  if (userIndex < 0) return { state: 'awaiting-user' };
  const conversationRequestId = conversationOf(fresh[userIndex]!);
  if (!conversationRequestId) return { state: 'unattributed-user' };
  if (fresh.some((update) => update['sessionUpdate'] === 'user_message_chunk' && conversationOf(update) !== conversationRequestId)) {
    throw new WorkBuddyGatewayError('JOB_REPLY_CORRELATION', '原会话同时出现多个新轮次，无法确认本次回复');
  }
  if (fresh.slice(0, userIndex).some((update) => conversationOf(update) === conversationRequestId)) {
    return { state: 'out-of-order' };
  }
  const turn = fresh.filter((update) => conversationOf(update) === conversationRequestId);
  if (turn.some((update) => boundary.messages.has(messageOf(update)) || boundary.modelRequests.has(modelRequestOf(update)))) {
    throw new WorkBuddyGatewayError('JOB_REPLY_CORRELATION', '本次回复包含已有轮次的消息或模型请求 ID');
  }
  const userText = turn.filter((update) => update['sessionUpdate'] === 'user_message_chunk')
    .map(updateText).join('').trim();
  if (userText !== prompt.trim()) return { state: 'prompt-mismatch' };
  return { state: 'matched', turn: { ...readTurn(turn, prompt, true), conversationRequestId } };
}

function replyModelFacts(models: WorkBuddyModelReadback[]): Set<string> {
  const facts = new Set<string>();
  for (const { modelRequestId, requestModelId, responseModelId } of models) {
    if (modelRequestId) facts.add(JSON.stringify(['call', modelRequestId]));
    if (requestModelId) facts.add(JSON.stringify(['request', modelRequestId, requestModelId]));
    if (responseModelId) facts.add(JSON.stringify(['response', modelRequestId, responseModelId]));
    if (requestModelId && responseModelId) {
      facts.add(JSON.stringify(['pair', modelRequestId, requestModelId, responseModelId]));
    }
  }
  return facts;
}

/** Jobs replay is flat on the wire. ACP POST notifications carry the same updates in params.update. */
function readTurn(updates: Record<string, unknown>[], prompt: string, correlateReplyModels = false): WorkBuddyTurn {
  const chunks: string[] = [];
  const seen = new Set<string>();
  const calls = new Map<string, Map<string, WorkBuddyModelReadback>>();
  const assistantMessagesWithCall = new Set<string>();
  const textWithoutEvidence = new Map<string, WorkBuddyModelReadback>();
  const user = updates.find((update) => update['sessionUpdate'] === 'user_message_chunk');
  const conversationId = user && nonempty(updateMeta(user)['codebuddy.ai/conversationRequestId']);
  const start = user ? updates.indexOf(user) : -1;
  const userChunks: string[] = [];
  let assistantStarted = false;
  for (const update of updates.slice(Math.max(start, 0))) {
    const type = update['sessionUpdate'];
    const meta = updateMeta(update);
    const conversationRequestId = nonempty(meta['codebuddy.ai/conversationRequestId']);
    if (type === 'user_message_chunk') {
      if (assistantStarted || conversationRequestId !== conversationId) break;
      userChunks.push(updateText(update));
      continue;
    }
    if (conversationId && conversationRequestId !== conversationId) continue;
    if (type !== 'agent_message_chunk' && type !== 'agent_message'
      && type !== 'agent_thought_chunk' && type !== 'tool_call' && type !== 'tool_call_update') continue;
    assistantStarted = true;

    const modelRequestId = nonempty(meta['codebuddy.ai/modelRequestId']);
    const requestModelId = nonempty(meta['codebuddy.ai/requestModelId']);
    const responseModelId = nonempty(meta['codebuddy.ai/responseModelId']);
    if (modelRequestId || requestModelId || responseModelId) {
      const key = JSON.stringify([conversationRequestId, modelRequestId]);
      const model = { conversationRequestId, modelRequestId, requestModelId, responseModelId };
      const observations = calls.get(key) ?? new Map<string, WorkBuddyModelReadback>();
      observations.set(JSON.stringify([requestModelId, responseModelId]), model);
      calls.set(key, observations);
    }

    if (type !== 'agent_message_chunk' && type !== 'agent_message') continue;
    const chunk = updateText(update);
    const messageId = nonempty(update['messageId']) ?? nonempty(meta['codebuddy.ai/messageId']);
    const messageKey = JSON.stringify([conversationRequestId, messageId]);
    if (modelRequestId && messageId) assistantMessagesWithCall.add(messageKey);
    if (chunk.trim() && !modelRequestId && !requestModelId && !responseModelId) {
      textWithoutEvidence.set(messageKey, { conversationRequestId, modelRequestId, requestModelId, responseModelId });
    }
    if (!chunk) continue;
    const timestamp = nonempty(meta['timestamp']);
    if (messageId && timestamp) {
      const key = JSON.stringify([messageId, timestamp, chunk]);
      if (seen.has(key)) continue;
      seen.add(key);
    }
    chunks.push(chunk);
  }
  const replayedPrompt = userChunks.join('').trim();
  if (replayedPrompt && replayedPrompt !== prompt.trim()) return { output: '', models: [] };
  const models = [...calls.values()].flatMap((observations) => {
    const values = [...observations.values()];
    // Preserve explicit values from unidentified calls. A later observation cannot complete an unidentified call.
    if (values[0]?.modelRequestId === null) return values;
    const withResponse = values.filter((value) => value.responseModelId);
    if (correlateReplyModels) {
      const response = withResponse[0];
      if (!response) return values;
      // This group contains only the same modelRequestId from the current snapshot.
      const pairedRequests = new Set(withResponse.map(({ requestModelId }) => requestModelId));
      for (const { requestModelId } of values) {
        if (requestModelId && !pairedRequests.has(requestModelId)) {
          withResponse.push({ ...response, requestModelId });
          pairedRequests.add(requestModelId);
        }
      }
      const pairedResponses = new Set(withResponse.filter((model) => model.requestModelId)
        .map((model) => model.responseModelId));
      return withResponse.filter((model) => model.requestModelId || !pairedResponses.has(model.responseModelId));
    }
    return withResponse.length ? withResponse : values.slice(0, 1);
  });
  // A metadata-free delta can share the model evidence of its identified assistant message.
  // When per-call evidence exists, other text still needs attribution.
  if (models.length) {
    for (const [key, observation] of textWithoutEvidence) {
      if (!assistantMessagesWithCall.has(key)) models.push(observation);
    }
  }
  const text = chunks.join('').trim();
  return { output: text === prompt.trim() ? '' : text, models };
}

/** 把上游信封 `{error:{code,message}}` 或 HTTP 状态归一为本地错误分类。 */
export function mapGatewayError(input: {
  status: number;
  code?: string | null;
  message?: string | null;
  path?: string;
}): WorkBuddyGatewayError {
  const code = input.code?.trim().toUpperCase() || '';
  const path = input.path ?? '';
  const known = OFFICIAL_CODES.has(code) ? (code as WorkBuddyGatewayErrorCode) : null;

  if (known === 'AUTH_REQUIRED' || known === 'AUTH_INVALID' || known === 'AUTH_RATE_LIMITED') {
    return new WorkBuddyGatewayError(
      known,
      known === 'AUTH_REQUIRED'
        ? '网关需要授权：请在请求头携带 X-CodeBuddy-Request: 1 与 Bearer token（凭据由调用方提供，不写入代码）'
        : known === 'AUTH_INVALID'
          ? '网关授权凭据无效，请更新 token 后重试'
          : '网关登录尝试过多，请稍后重试',
      { status: input.status, details: { upstreamCode: code, path } },
    );
  }
  if (known === 'SESSION_NOT_FOUND' || known === 'JOB_NOT_FOUND' || known === 'RUN_NOT_FOUND') {
    return new WorkBuddyGatewayError(
      known,
      known === 'SESSION_NOT_FOUND'
        ? '找不到原会话，请重新绑定原会话后再继续；不要新建同名会话以免误投'
        : known === 'JOB_NOT_FOUND'
          ? '找不到指定 Job，停止操作已中止'
          : '找不到指定 Run，停止操作已中止',
      { status: input.status, details: { upstreamCode: code, path } },
    );
  }
  if (input.status === 401) {
    return mapGatewayError({ ...input, code: 'AUTH_REQUIRED' });
  }
  if (input.status === 429) {
    return mapGatewayError({ ...input, code: 'RATE_LIMITED' });
  }
  if (input.status === 408 || input.status === 409 || input.status === 423) {
    return new WorkBuddyGatewayError('BUSY', '目标会话或 Job 正忙，请稍后重试', {
      status: input.status,
      details: { path },
    });
  }
  if (known) {
    return new WorkBuddyGatewayError(known, input.message?.slice(0, 500) || `网关返回 ${code}`, {
      status: input.status,
      details: { upstreamCode: code, path },
    });
  }
  if (input.status === 404) {
    const inferred: WorkBuddyGatewayErrorCode = path.includes('/sessions')
      ? 'SESSION_NOT_FOUND'
      : path.includes('/jobs')
        ? 'JOB_NOT_FOUND'
        : path.includes('/runs')
          ? 'RUN_NOT_FOUND'
          : 'NOT_FOUND';
    return mapGatewayError({ ...input, code: inferred });
  }
  if (input.status >= 500) {
    return new WorkBuddyGatewayError('INTERNAL_ERROR', input.message?.slice(0, 500) || '网关内部错误', {
      status: input.status,
      details: { path },
    });
  }
  return new WorkBuddyGatewayError('BAD_REQUEST', input.message?.slice(0, 500) || '网关请求参数错误', {
    status: input.status,
    details: { path },
  });
}

/** 网络异常分类：端口变化（连接被拒）与断线分开处理。 */
export function mapNetworkError(error: unknown, path = ''): WorkBuddyGatewayError {
  // Node fetch 把 ECONNREFUSED 放在 TypeError.cause.code 上，需逐层取出。
  let code = '';
  let cursor: unknown = error;
  for (let depth = 0; depth < 4; depth += 1) {
    if (typeof cursor !== 'object' || cursor === null) break;
    const candidate = (cursor as { code?: unknown; cause?: unknown }).code;
    if (typeof candidate === 'string' && candidate) { code = candidate; break; }
    cursor = (cursor as { cause?: unknown }).cause;
  }
  const message = error instanceof Error ? error.message.slice(0, 300) : '网络请求失败';
  if (['ECONNREFUSED', 'ENOTFOUND', 'EADDRNOTAVAIL'].includes(code)) {
    return new WorkBuddyGatewayError('PORT_CHANGED', '网关端口不可达，请重新发现实际监听端口', {
      details: { cause: code, path },
    });
  }
  if (['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ABORT_ERR'].includes(code) || message.includes('fetch failed')) {
    return new WorkBuddyGatewayError('DISCONNECTED', '网关连接中断，请重新订阅', {
      details: { cause: code || 'fetch failed', path },
    });
  }
  return new WorkBuddyGatewayError('NETWORK_ERROR', message, { details: { cause: code, path } });
}

/**
 * ACP JSON-RPC 错误（例如 -32000 Authentication required）不会走 HTTP 4xx，
 * 必须单独分类，否则会被误当成成功回执。
 */
export function mapAcpRpcError(reply: Record<string, unknown>): WorkBuddyGatewayError | null {
  const raw = reply['error'];
  if (!isRecord(raw)) return null;
  const code = typeof raw['code'] === 'number' ? raw['code'] : 0;
  const message = typeof raw['message'] === 'string' ? raw['message'].slice(0, 300) : 'ACP JSON-RPC 错误';
  const details = { jsonrpcCode: code };
  if (code === -32000 || /authentication required|unauthor|not logged in|login required/i.test(message)) {
    return new WorkBuddyGatewayError('AUTH_REQUIRED', `ACP 未登录或授权失效：${message}`, { details });
  }
  if (code === -32601 || /method not found/i.test(message)) {
    return new WorkBuddyGatewayError('ACP_UNAVAILABLE', `ACP 能力不可用：${message}`, { details });
  }
  if (code === -32602) {
    return new WorkBuddyGatewayError('BAD_REQUEST', `ACP 参数无效：${message}`, { details });
  }
  return new WorkBuddyGatewayError('BAD_REQUEST', `ACP 请求失败：${message}`, { details });
}

/** 上游 ID 必须是完整稳定 ID；短 ID / 同名展示名不允许用于寻址或停止。 */
export function isFullUpstreamId(value: string | undefined): boolean {
  const id = (value ?? '').trim();
  return id.length >= 16 && id.length <= 500 && /^[A-Za-z0-9._:-]+$/.test(id);
}

/**
 * Job ID 允许上游返回短 ID（实测 8 位）：只要求精确、无空白，不做前缀猜测。
 * 原会话 ID 仍必须用 isFullUpstreamId() 要求完整 ID。
 */
export function isUsableJobId(value: string | undefined): boolean {
  const id = (value ?? '').trim();
  return id.length >= 4 && id.length <= 500 && /^[A-Za-z0-9._:-]+$/.test(id);
}

export function normalizeWorkBuddyCwd(value: string | undefined): string {
  return (value ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
}

function sameCwd(a: string, b: string): boolean {
  const left = normalizeWorkBuddyCwd(a);
  const right = normalizeWorkBuddyCwd(b);
  const windowsPath = /^(?:[a-z]:\/|\/\/)/i;
  return Boolean(left) && (windowsPath.test(left) && windowsPath.test(right)
    ? left.toLowerCase() === right.toLowerCase() : left === right);
}

export interface GatewayResponse {
  status: number;
  body: unknown;
}

export interface HttpRequestInit {
  headers: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
  redirect?: RequestRedirect;
  onResponseProgress?: (progress: HttpResponseProgress) => void;
}

interface HttpResponseProgress {
  httpStatus: number;
  bodyMode: 'sse' | 'buffered';
  sseFrames: number;
  matchedReply: boolean;
}

export interface SseEvent {
  id?: string;
  event?: string;
  data: string;
}

/** 传输层可注入：测试用 mock，生产用下面的 fetch 实现。 */
export interface GatewayTransport {
  request(method: string, url: string, init: HttpRequestInit): Promise<GatewayResponse>;
  stream(url: string, init: HttpRequestInit): AsyncIterable<SseEvent>;
}

function envelopeBody(body: unknown): Record<string, unknown> {
  if (!isRecord(body)) return {};
  if (isRecord(body.error)) return body.error;
  return body;
}

async function* responseChunks(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** 默认 fetch 传输：仅处理 HTTP/SSE 编解码，不做任何凭据注入。 */
export class FetchGatewayTransport implements GatewayTransport {
  async request(method: string, url: string, init: HttpRequestInit): Promise<GatewayResponse> {
    const response = await globalThis.fetch(url, {
      method,
      headers: init.headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: init.signal,
      redirect: init.redirect,
    });
    const requestId = isRecord(init.body) && typeof init.body['method'] === 'string' ? init.body['id'] : undefined;
    const bodyMode = response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')
      ? 'sse' : 'buffered';
    init.onResponseProgress?.({ httpStatus: response.status, bodyMode, sseFrames: 0, matchedReply: false });
    if (response.ok && response.body && requestId !== undefined && bodyMode === 'sse') {
      const frames: Record<string, unknown>[] = [];
      for await (const event of parseSseStream(responseChunks(response.body))) {
        for (const frame of acpFrames(safeJson(event.data))) {
          frames.push(frame);
          const matchedReply = frame['id'] === requestId && ('result' in frame || 'error' in frame);
          init.onResponseProgress?.({
            httpStatus: response.status, bodyMode, sseFrames: frames.length, matchedReply,
          });
          // A matched JSON-RPC response terminates the call even if the HTTP SSE stays open.
          if (matchedReply) {
            return { status: response.status, body: frames };
          }
        }
      }
      return { status: response.status, body: frames };
    }
    const text = await response.text();
    let body: unknown = {};
    if (text) {
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        // ACP over HTTP 返回 SSE 文本；保留完整帧供 JSON-RPC 解析（上限防止异常大响应）。
        body = { message: text.slice(0, 200_000) };
      }
    }
    return { status: response.status, body };
  }

  async *stream(url: string, init: HttpRequestInit): AsyncIterable<SseEvent> {
    const response = await globalThis.fetch(url, {
      headers: { ...init.headers, Accept: 'text/event-stream' },
      signal: init.signal,
    });
    if (!response.ok || !response.body) throw mapGatewayError({ status: response.status, path: url });
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const event: SseEvent = { data: '' };
        for (const line of frame.split('\n')) {
          if (line.startsWith('id:')) event.id = line.slice(3).trim();
          else if (line.startsWith('event:')) event.event = line.slice(6).trim();
          else if (line.startsWith('data:')) event.data += line.slice(5).trim();
        }
        if (event.data) yield event;
        boundary = buffer.indexOf('\n\n');
      }
    }
  }
}

export interface WorkBuddyLocalIdentity {
  deviceId: string;
  accountRef: string;
  cwd: string;
}

export interface WorkBuddyDispatchIdentity extends WorkBuddyLocalIdentity {
  agentId: string;
  platformId: string;
  /** 展示名；不参与寻址。 */
  sessionKey?: string;
  /** 续接原会话必须使用完整上游会话 ID。 */
  upstreamSessionId?: string;
}

export interface WorkBuddyAcpCapability {
  model?: string | null;
  contextWindowTiers?: string[];
  detail?: string;
}

export interface WorkBuddyHttpConfig {
  /** 网关地址或解析器；解析器每次调用都重新求值，用于端口自动分配后的重新发现。 */
  baseUrl?: string | (() => string | Promise<string>);
  /** 反向代理子路径，例如 `/cnb-xxx`。 */
  basePath?: string;
  /** 只接受 provider，避免把凭据写进代码或配置对象。 */
  token?: () => string | Promise<string>;
  transport?: GatewayTransport;
  /** 本机设备/账号/cwd 绑定；缺省时身份核对 fail-closed。 */
  localIdentity?: () => WorkBuddyLocalIdentity | Promise<WorkBuddyLocalIdentity>;
  /** ACP configOptions 探针；未注入时能力状态为 unverified。 */
  acpProbe?: () => WorkBuddyAcpCapability | Promise<WorkBuddyAcpCapability>;
  maxConcurrency?: number;
  portRefreshAttempts?: number;
}

export interface DispatchWorkBuddyInput {
  identity: WorkBuddyDispatchIdentity;
  prompt: string;
  /** Daxe run ID，写入 Job name 用于停止时精确比对。 */
  runId: string;
  mode?: 'new' | 'resume';
  model?: string;
  effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  permissionMode?: 'default' | 'acceptEdits' | 'plan' | 'auto' | 'dontAsk' | 'bypassPermissions';
  signal?: AbortSignal;
}

export interface DispatchWorkBuddyResult {
  jobId: string;
  sessionId: string | null;
  mode: 'new' | 'resume';
}

export interface AcpResumeInput {
  identity: WorkBuddyDispatchIdentity;
  /** 同一已确认会话可传多轮 prompt；每轮都等 JSON-RPC 响应后才继续。 */
  prompt: string | readonly string[];
  images?: NativeChatTurn['images'];
  permission?: NativeChatTurn['permission'];
  model?: string;
  effort?: string;
  signal?: AbortSignal;
  onStage?: (stage: 'setup' | 'load' | 'prompt') => void;
  /**
   * TAN-11193：原会话续接期间的 ACP 通知帧进展。
   * 轮巡用它区分「真的在跑工具/输出」和「只剩 HTTP 连接」；没有通知帧就交给空闲窗口回收。
   */
  onProgress?: (event: { kind: 'tool' | 'text'; detail?: string }) => void;
}

export interface AcpResumeResult {
  /** 由 session/load 返回并与绑定 ID 精确比对通过的会话。 */
  sessionId: string;
  loadSession: true;
  /** 目标会话的确认方式：上游回显 sessionId，或按会话列表复核。 */
  confirmation: 'echo' | 'session-list';
  /** 只有拿到与本次请求 ID 对应的有效终态结果才计入；取消不计成功轮次。 */
  turns: number;
  /** 协议终态：取消是合法结果，但不能被写成 succeeded。 */
  status: 'succeeded' | 'canceled';
  stopReason: string;
  /** 从 session/update 通知帧中提取的续接输出，供 Daxe 回读。 */
  output: string;
  models: WorkBuddyModelReadback[];
  results: Record<string, unknown>[];
}

/** 一次 JSON-RPC 调用的有效响应与同批通知帧（通知不含本次请求 ID）。 */
interface AcpRpcEnvelope {
  requestId: string;
  reply: Record<string, unknown>;
  notifications: Record<string, unknown>[];
}

interface AcpCallResult {
  result: Record<string, unknown>;
  notifications: Record<string, unknown>[];
}

export interface StopWorkBuddyInput {
  runId: string;
  jobId: string;
}

const DEFAULT_BASE_URL = 'http://127.0.0.1:8321';

function normalizeBaseUrl(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new WorkBuddyGatewayError('BAD_REQUEST', '网关地址必须是 http(s) URL');
  }
  return trimmed;
}

function joinPath(basePath: string | undefined, path: string): string {
  const prefix = (basePath ?? '').trim().replace(/^\/+|\/+$/g, '');
  return prefix ? `/${prefix}${path}` : path;
}

/**
 * CLI HTTP Beta 的可注入适配器。
 *
 * 约定：
 * - 投递前必须核对设备、账号、完整会话 ID 与 cwd（任一不符即拒绝，不新建同名会话）；
 * - 端口变化时重新调用 baseUrl 解析器，换端口才重试；
 * - 停止只命中 runId + 完整 jobId 双重匹配的 Job。
 */
export class WorkBuddyHttpAdapter {
  private readonly config: WorkBuddyHttpConfig;
  private readonly transport: GatewayTransport;
  private readonly inFlight = new Set<string>();
  private readonly jobsByRun = new Map<string, string>();
  private readonly seenEvents = new Set<string>();
  readonly portChanges: Array<{ from: string; to: string }> = [];

  constructor(config: WorkBuddyHttpConfig = {}) {
    this.config = config;
    this.transport = config.transport ?? new FetchGatewayTransport();
  }

  private async baseUrl(): Promise<string> {
    const resolver = this.config.baseUrl;
    const value = typeof resolver === 'function' ? await resolver() : (resolver ?? DEFAULT_BASE_URL);
    return normalizeBaseUrl(value);
  }

  private async url(path: string): Promise<string> {
    return `${await this.baseUrl()}${joinPath(this.config.basePath, path)}`;
  }

  private async headers(): Promise<Record<string, string>> {
    const token = await this.config.token?.();
    return {
      [WORKBUDDY_CLI_HTTP_BETA.authHeader]: WORKBUDDY_CLI_HTTP_BETA.authHeaderValue,
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  }

  private async request(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    fixedBaseUrl?: string,
  ): Promise<Record<string, unknown>> {
    const attempts = fixedBaseUrl ? 1 : Math.max(1, this.config.portRefreshAttempts ?? 1) + 1;
    let lastUrl = '';
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const url = fixedBaseUrl ? `${fixedBaseUrl}${joinPath(this.config.basePath, path)}` : await this.url(path);
      lastUrl = url;
      try {
        const headers = await this.headers();
        signal?.throwIfAborted();
        const response = await this.transport.request(method, url, {
          headers,
          ...(body === undefined ? {} : { body }),
          ...(signal ? { signal } : {}),
          ...(fixedBaseUrl && method === 'POST' ? { redirect: 'error' as const } : {}),
        });
        if (fixedBaseUrl) signal?.throwIfAborted();
        if (response.status >= 400 || (fixedBaseUrl && (response.status < 200 || response.status >= 300))) {
          const error = envelopeBody(response.body);
          throw mapGatewayError({
            status: response.status,
            code: typeof error['code'] === 'string' ? error['code'] : null,
            message: typeof error['message'] === 'string' ? error['message'] : null,
            path,
          });
        }
        // 大多数 REST 端点是 {data:{...}}，ACP connect 等端点直接返回裸对象。
        const data = isRecord(response.body)
          ? (isRecord(response.body['data']) ? response.body['data'] : response.body)
          : {};
        // 上游 body 里也可能有 `status`（如 job 的 busy/idle）；HTTP 状态放独立键，避免覆盖。
        return { ...data, httpStatus: response.status };
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof WorkBuddyGatewayError) {
          if (error.code === 'PORT_CHANGED' && attempt < attempts - 1) {
            const next = await this.url(path);
            if (next !== url) {
              this.portChanges.push({ from: url, to: next });
              continue;
            }
          }
          throw error;
        }
        const mapped = mapNetworkError(error, path);
        if (mapped.code === 'PORT_CHANGED' && attempt < attempts - 1) {
          const next = await this.url(path);
          if (next !== url) {
            this.portChanges.push({ from: url, to: next });
            continue;
          }
        }
        throw mapped;
      }
    }
    throw new WorkBuddyGatewayError('PORT_CHANGED', `网关端口持续变化，最后地址 ${lastUrl}`, {
      details: { attempts },
    });
  }

  private async requireLocalIdentity(): Promise<WorkBuddyLocalIdentity> {
    const local = await this.config.localIdentity?.();
    if (!local || !local.deviceId?.trim() || !local.accountRef?.trim() || !local.cwd?.trim()) {
      throw new WorkBuddyGatewayError(
        'IDENTITY_MISMATCH',
        '缺少本机设备/账号/cwd 绑定，拒绝投递；请先完成连接绑定',
      );
    }
    return local;
  }

  /** 投递前核对：设备、账号引用、cwd、完整会话 ID，且会话确实存在。 */
  async preflight(input: WorkBuddyDispatchIdentity, signal?: AbortSignal): Promise<{ cwd: string; sessionId: string | null }> {
    const target = await this.preflightIdentity(input);
    if (target.sessionId) await this.requireListedSession(target.sessionId, target.cwd, signal);
    return target;
  }

  async listChatSessions(signal?: AbortSignal): Promise<Array<{ id: string; cwd: string; title: string; updatedAt: string }>> {
    const data = await this.request('GET', '/api/v1/sessions?cwd=*', undefined, signal);
    const sessions = Array.isArray(data['sessions']) ? data['sessions'] : [];
    return sessions.flatMap((item) => {
      if (!isRecord(item) || typeof item['id'] !== 'string' || !isFullUpstreamId(item['id']) ||
          typeof item['cwd'] !== 'string' || !item['cwd']) return [];
      const time = item['updatedAt'] ?? item['lastActiveAt'];
      const timestamp = typeof time === 'number' ? time < 1e12 ? time * 1000 : time : Date.parse(String(time ?? ''));
      return [{
        id: item['id'],
        cwd: item['cwd'],
        title: String(item['title'] ?? item['name'] ?? 'WorkBuddy 会话').slice(0, 160),
        updatedAt: new Date(Number.isFinite(timestamp) ? timestamp : 0).toISOString(),
      }];
    });
  }

  private async preflightIdentity(input: WorkBuddyDispatchIdentity): Promise<{ cwd: string; sessionId: string | null }> {
    const local = await this.requireLocalIdentity();
    const fields = {
      agentId: input.agentId?.trim(),
      platformId: input.platformId?.trim(),
      deviceId: input.deviceId?.trim(),
      accountRef: input.accountRef?.trim(),
      cwd: normalizeWorkBuddyCwd(input.cwd),
    };
    for (const [key, value] of Object.entries(fields)) {
      if (!value) {
        throw new WorkBuddyGatewayError('IDENTITY_MISMATCH', `身份字段 ${key} 为空，拒绝投递`, {
          details: { field: key },
        });
      }
    }
    if (fields.deviceId !== local.deviceId.trim() || fields.accountRef !== local.accountRef.trim()) {
      throw new WorkBuddyGatewayError('IDENTITY_MISMATCH', '设备或账号绑定与本机不一致，拒绝投递', {
        details: { field: fields.deviceId !== local.deviceId.trim() ? 'deviceId' : 'accountRef' },
      });
    }
    if (!sameCwd(fields.cwd ?? '', local.cwd)) {
      throw new WorkBuddyGatewayError('IDENTITY_MISMATCH', 'cwd 与本机绑定不一致，拒绝投递', {
        details: { field: 'cwd' },
      });
    }
    const sessionId = input.upstreamSessionId?.trim() || null;
    if (!sessionId) return { cwd: fields.cwd ?? '', sessionId: null };
    if (!isFullUpstreamId(sessionId)) {
      throw new WorkBuddyGatewayError(
        'IDENTITY_MISMATCH',
        '原会话 ID 不完整（短 ID 或展示名不能寻址），请重新绑定完整会话 ID',
        { details: { field: 'upstreamSessionId' } },
      );
    }
    return { cwd: fields.cwd ?? '', sessionId };
  }

  private async requireListedSession(sessionId: string, cwd: string, signal?: AbortSignal): Promise<void> {
    const listed = await this.request('GET', `/api/v1/sessions?cwd=${encodeURIComponent(cwd)}`, undefined, signal);
    const sessions = Array.isArray(listed['sessions']) ? listed['sessions'] : [];
    const match = sessions.find((item) => isRecord(item) && item['id'] === sessionId);
    if (!match) {
      throw new WorkBuddyGatewayError(
        'SESSION_NOT_FOUND',
        '会话列表中找不到目标会话，请重新绑定原会话后再继续',
        { details: { kind: 'rebind-required', action: 'rebind', sessionId } },
      );
    }
    const sessionCwd = isRecord(match) && typeof match['cwd'] === 'string' ? match['cwd'] : '';
    if (!sameCwd(sessionCwd, cwd)) {
      throw new WorkBuddyGatewayError('IDENTITY_MISMATCH', '原会话的 cwd 与投递 cwd 不一致，拒绝投递', {
        details: { field: 'cwd' },
      });
    }
  }

  /** 网关健康检查 + ACP 模型/上下文档位探测；未注入探针时全部 unverified。 */
  async probe(): Promise<{
    status: 'ready' | 'unverified';
    version: string | null;
    cwd: string | null;
    model: string | null;
    contextWindowTiers: string[];
    detail: string;
  }> {
    const health = await this.request('GET', '/api/v1/health');
    const info = await this.request('GET', '/api/v1/info');
    const version = typeof info['version'] === 'string' ? info['version'] : null;
    const cwd = typeof info['cwd'] === 'string' ? normalizeWorkBuddyCwd(info['cwd']) : null;
    const local = this.config.localIdentity ? await this.config.localIdentity() : null;
    if (local && cwd && !sameCwd(cwd, local.cwd)) {
      throw new WorkBuddyGatewayError('IDENTITY_MISMATCH', '网关 cwd 与本机绑定不一致', {
        details: { field: 'cwd' },
      });
    }
    if (!this.config.acpProbe) {
      return {
        status: 'unverified',
        version,
        cwd,
        model: null,
        contextWindowTiers: [],
        detail: health['status'] === 'ok' || health['status'] === undefined
          ? '网关可达，但未注入 ACP 探针：模型与档位未验证'
          : '网关健康状态异常',
      };
    }
    const capability = await this.config.acpProbe();
    return {
      status: 'ready',
      version,
      cwd,
      model: typeof capability.model === 'string' ? capability.model : null,
      contextWindowTiers: (capability.contextWindowTiers ?? []).filter((item) => typeof item === 'string'),
      detail: capability.detail ?? 'ACP configOptions 已探测',
    };
  }

  /** 读取 Job 详情（终态、sessionId、状态字段）；Job 不存在映射为 JOB_NOT_FOUND。 */
  async getJob(jobId: string, signal?: AbortSignal, fixedBaseUrl?: string): Promise<Record<string, unknown>> {
    if (!isUsableJobId(jobId)) {
      throw new WorkBuddyGatewayError('IDENTITY_MISMATCH', '读取 Job 详情需要有效 jobId', {
        details: { field: 'jobId' },
      });
    }
    const data = await this.request('GET', `/api/v1/jobs/${encodeURIComponent(jobId)}`, undefined, signal, fixedBaseUrl);
    // 实测 GET /jobs/:id 的信封是 { data: { job: {...} } }；列表接口则是 { data: { jobs: [...] } }。
    return isRecord(data['job']) ? (data['job'] as Record<string, unknown>) : data;
  }

  /** 读取 Job 的 ACP replay 片段，用作 run 的文本回执（不启动额外 worker）。 */
  async getJobTranscript(jobId: string, signal?: AbortSignal, fixedBaseUrl?: string): Promise<{ sessionId: string | null; updates: unknown[] }> {
    if (!isUsableJobId(jobId)) {
      throw new WorkBuddyGatewayError('IDENTITY_MISMATCH', '读取 transcript 需要有效 jobId', {
        details: { field: 'jobId' },
      });
    }
    const data = await this.request('GET', `/api/v1/jobs/${encodeURIComponent(jobId)}/transcript`,
      undefined, signal, fixedBaseUrl);
    return {
      sessionId: typeof data['sessionId'] === 'string' ? data['sessionId'] : null,
      updates: Array.isArray(data['updates']) ? (data['updates'] as unknown[]) : [],
    };
  }

  async getJobTurn(jobId: string, sessionId: string, prompt: string, signal?: AbortSignal): Promise<WorkBuddyTurn> {
    const replay = await this.getJobTranscript(jobId, signal);
    if (!isFullUpstreamId(sessionId) || replay.sessionId !== sessionId) {
      throw new WorkBuddyGatewayError('SESSION_MISMATCH', 'Job transcript 与目标会话 ID 不一致', {
        details: { jobId, sessionId },
      });
    }
    return readTurn(replay.updates.flatMap((update) => updateForSession(update, sessionId)), prompt);
  }

  private checkReplySession(detail: Record<string, unknown>, sessionId: string, cwd: string, requireCwd = false): void {
    if (detail['sessionId'] !== sessionId) {
      throw new WorkBuddyGatewayError('SESSION_MISMATCH', '网关 Job 与绑定的原会话不一致');
    }
    if ((requireCwd || detail['cwd'] !== undefined || detail['alive'] === true)
      && (typeof detail['cwd'] !== 'string' || !sameCwd(detail['cwd'], cwd))) {
      throw new WorkBuddyGatewayError('IDENTITY_MISMATCH', '网关 Job 的 cwd 与原绑定不一致', { details: { field: 'cwd' } });
    }
  }

  private replyJobIds(detail: Record<string, unknown>, sessionId: string): { short: string | null; stable: string | null } {
    const distinctId = (value: unknown) => {
      const id = nonempty(value);
      return id && id !== sessionId && isUsableJobId(id) ? id : null;
    };
    const short = distinctId(detail['shortId']);
    const stable = distinctId(detail['fullId']);
    const shortIds = new Set(short ? [short] : []);
    const stableIds = new Set(stable ? [stable] : []);
    for (const value of [detail['id'], detail['jobId']]) {
      const id = distinctId(value);
      if (!id) continue;
      // Older responses put the eight-hex-digit short ID in id/jobId.
      // Explicit fullId/shortId determine the role when supplied.
      if (id !== stable && (id === short || /^[a-f0-9]{8}$/i.test(id))) shortIds.add(id);
      else stableIds.add(id);
    }
    if (shortIds.size > 1 || stableIds.size > 1 || (short && short === stable)) {
      throw new WorkBuddyGatewayError('IDENTITY_MISMATCH', '网关详情中的 Job 标识互相冲突', {
        details: { field: 'jobId' },
      });
    }
    return { short: [...shortIds][0] ?? null, stable: [...stableIds][0] ?? null };
  }

  private jobReplySettled(detail: Record<string, unknown>): boolean {
    return detail['state'] === 'done' && detail['settled'] === true
      && (detail['status'] === 'idle' || (detail['alive'] === false && !detail['status']));
  }

  private jobAcceptsReply(detail: Record<string, unknown>): boolean {
    if (detail['alive'] === false) return false;
    if (detail['alive'] !== true) {
      // Legacy gateways may omit process liveness on completed jobs. ACP verifies the original session separately.
      if (['done', 'failed', 'stopped'].includes(String(detail['state'])) && detail['settled'] === true) return false;
      throw new WorkBuddyGatewayError('BUSY', '网关未确认原 Job 可接收输入');
    }
    if (detail['status'] === 'waiting' && ['working', 'blocked', 'done'].includes(String(detail['state']))) return true;
    if (detail['state'] === 'done' && detail['status'] === 'idle' && detail['settled'] === true) return true;
    if (detail['state'] === 'failed' || detail['state'] === 'stopped') {
      throw new WorkBuddyGatewayError('JOB_REPLY_FAILED', '原 Job 处于失败或停止状态');
    }
    throw new WorkBuddyGatewayError('BUSY', '原 Job 正忙，无法安全追加输入');
  }

  /** Return null only when the original Job is unavailable before any reply has been attempted. */
  async resumeLiveJob(input: LiveJobReplyInput): Promise<LiveJobReplyResult | null> {
    const { cwd, sessionId } = await this.preflightIdentity(input.identity);
    if (!sessionId || !isUsableJobId(input.jobId)) {
      throw new WorkBuddyGatewayError('IDENTITY_MISMATCH', '追加输入需要原 Job 和完整会话 ID');
    }
    if (!input.prompt.trim()) throw new WorkBuddyGatewayError('BAD_REQUEST', '追加输入不能为空');
    const deadline = input.timeoutMs && input.timeoutMs > 0 ? AbortSignal.timeout(input.timeoutMs) : undefined;
    const signal = input.signal && deadline ? AbortSignal.any([input.signal, deadline]) : (input.signal ?? deadline ?? new AbortController().signal);
    const baseUrl = await this.baseUrl();
    const route = `/api/v1/jobs/${encodeURIComponent(sessionId)}`;
    const key = `${baseUrl}${joinPath(this.config.basePath, route)}`;
    if (activeJobReplies.has(key)) throw new WorkBuddyGatewayError('BUSY', '原 Job 已有 Daxe 回复在等待回执');
    activeJobReplies.add(key);
    let attempted = false;
    let acknowledged = false;
    let sawNewUser = false;
    let sawOutput = false;
    let freshTerminal = false;
    let replayState: ReplyReplay['state'] | 'incomplete-final' | null = null;
    try {
      signal.throwIfAborted();
      const initial = await this.getJob(input.jobId, signal, baseUrl).catch((error: unknown) => {
        if (error instanceof WorkBuddyGatewayError && error.status === 404
          && ['JOB_NOT_FOUND', 'NOT_FOUND'].includes(error.code)) return null;
        throw error;
      });
      if (!initial) return null;
      this.checkReplySession(initial, sessionId, cwd);
      const original = this.replyJobIds(initial, sessionId);
      if (input.jobId !== sessionId && input.jobId !== original.short && input.jobId !== original.stable) {
        throw new WorkBuddyGatewayError('IDENTITY_MISMATCH', '网关详情与绑定的 Job ID 不一致', {
          details: { field: 'jobId' },
        });
      }
      if (!this.jobAcceptsReply(initial)) return null;
      const jobAddress = original.stable ?? original.short;
      if (!jobAddress) {
        throw new WorkBuddyGatewayError('IDENTITY_MISMATCH', '网关未提供独立于会话 ID 的 Job 标识，无法安全投递', {
          details: { field: 'jobId' },
        });
      }
      const readSameJob = async () => {
        const detail = await this.getJob(sessionId, signal, baseUrl);
        this.checkReplySession(detail, sessionId, cwd, true);
        const current = this.replyJobIds(detail, sessionId);
        const comparable = (['short', 'stable'] as const).filter((part) => original[part] && current[part]);
        if (!comparable.length || comparable.some((part) => original[part] !== current[part])) {
          throw new WorkBuddyGatewayError('IDENTITY_MISMATCH', '网关无法确认详情仍属于原 Job', {
            details: { field: 'jobId' },
          });
        }
        return detail;
      };

      const readReplay = async () => {
        const replay = await this.getJobTranscript(jobAddress, signal, baseUrl);
        if (replay.sessionId !== sessionId) {
          throw new WorkBuddyGatewayError('SESSION_MISMATCH', '原 Job transcript 返回了不同的会话 ID');
        }
        return replay.updates.flatMap((update) => updateForSession(update, sessionId));
      };
      const boundary = replyBoundary(await readReplay());
      const before = await readSameJob();
      if (!this.jobAcceptsReply(before)) return null;
      if (['state', 'status', 'idleSince', 'lastActivityAt'].some((field) => initial[field] !== before[field])) {
        throw new WorkBuddyGatewayError('BUSY', '采集 transcript 期间原 Job 状态已变化，请重新核对');
      }

      signal.throwIfAborted();
      attempted = true;
      const replyPath = `/api/v1/jobs/${encodeURIComponent(jobAddress)}/reply`;
      const receipt = await this.request('POST', replyPath, { text: input.prompt, bash: false }, signal, baseUrl);
      if (receipt['success'] === false || receipt['ok'] === false || receipt['error']) {
        throw new WorkBuddyGatewayError('JOB_REPLY_FAILED', '网关明确拒绝本次追加输入');
      }
      if (receipt['sessionId'] !== undefined && receipt['sessionId'] !== sessionId) {
        throw new WorkBuddyGatewayError('SESSION_MISMATCH', '原 Job 追加输入回执返回了不同的会话 ID');
      }
      acknowledged = true;
      let observedActive = false;
      let conversationRequestId: string | undefined;
      let longestObservedOutput = '';
      const observedModelFacts = new Set<string>();
      const readReply = async () => {
        const { state, turn } = readJobReply(await readReplay(), boundary, input.prompt);
        replayState = state;
        if (!turn) return null;
        sawNewUser = true;
        if (conversationRequestId && conversationRequestId !== turn.conversationRequestId) {
          throw new WorkBuddyGatewayError('JOB_REPLY_CORRELATION', '原 Job 回放中的续接轮次发生变化');
        }
        conversationRequestId = turn.conversationRequestId;

        if (turn.output.startsWith(longestObservedOutput)) {
          longestObservedOutput = turn.output;
        } else if (!longestObservedOutput.startsWith(turn.output)) {
          throw new WorkBuddyGatewayError('JOB_REPLY_CORRELATION', '原 Job 同一轮次的助手正文无法按追加顺序对账');
        }
        const currentFacts = replyModelFacts(turn.models);
        for (const fact of currentFacts) {
          observedModelFacts.add(fact);
          if (observedModelFacts.size > MAX_REPLY_MODEL_FACTS) {
            throw new WorkBuddyGatewayError('JOB_REPLY_CORRELATION', '原 Job 模型证据超出单次回放可核对的范围');
          }
        }
        // A fresh snapshot must contain every fact observed during this reply. Only that snapshot is returned.
        const complete = turn.output === longestObservedOutput && currentFacts.size === observedModelFacts.size;
        return { turn, complete };
      };
      for (;;) {
        await readReply();
        const current = await readSameJob();
        if (current['state'] === 'failed' || current['state'] === 'stopped') {
          throw new WorkBuddyGatewayError('JOB_REPLY_FAILED', `原 Job 回复后进入 ${current['state']} 状态`);
        }
        observedActive ||= current['status'] === 'busy' || current['state'] === 'working' || current['settled'] === false;
        const advanced = ['idleSince', 'firstTerminalAt'].some((field) =>
          typeof before[field] === 'number' && typeof current[field] === 'number' && current[field] > before[field]);
        freshTerminal = this.jobReplySettled(current) && (observedActive || advanced);
        if (freshTerminal) {
          // The replay read before the terminal detail can still contain a partial answer.
          const final = await readReply();
          sawOutput = Boolean(final?.turn.output);
          if (final?.turn.output) {
            if (final.complete) {
              const confirmed = await readSameJob();
              freshTerminal = this.jobReplySettled(confirmed)
                && ['idleSince', 'lastActivityAt', 'firstTerminalAt'].every((field) => confirmed[field] === current[field]);
              if (freshTerminal) return { ...final.turn, sessionId };
            } else {
              replayState = 'incomplete-final';
            }
          }
        }
        await delay(Math.max(10, input.pollMs ?? 800), undefined, { signal });
      }
    } catch (error) {
      const details = { targetSessionId: sessionId, attempted, acknowledged, sawNewUser, sawOutput, freshTerminal, replayState };
      if (signal.aborted) {
        if (!(signal.reason instanceof Error && signal.reason.name === 'TimeoutError')) {
          throw new WorkBuddyGatewayError('JOB_REPLY_CANCELED', '已取消本次 Job 续接等待', { details });
        }
        if (freshTerminal && sawNewUser && !sawOutput) {
          throw new WorkBuddyGatewayError('JOB_REPLY_OUTPUT_MISSING', '原 Job 本轮已结束，未收到可归属的助手正文', { details });
        }
        throw new WorkBuddyGatewayError('JOB_REPLY_TIMEOUT', '等待原 Job 本轮助手正文与终态超时', { details });
      }
      if (attempted && error instanceof WorkBuddyGatewayError) {
        if (error.code.startsWith('JOB_REPLY_') || error.code === 'SESSION_MISMATCH'
          || error.code === 'IDENTITY_MISMATCH' || (!acknowledged && error.status && error.status < 500)) {
          throw new WorkBuddyGatewayError(error.code, error.message, { details: { ...error.details, ...details } });
        }
        throw new WorkBuddyGatewayError('JOB_REPLY_UNCERTAIN', '原 Job 已尝试追加输入，结果无法确认', {
          details: { ...details, upstreamCode: error.code },
        });
      }
      throw error;
    } finally {
      activeJobReplies.delete(key);
    }
  }

  /** ACP connect / JSON-RPC / disconnect（HTTP 传输，连接 ID 由调用方保存）。 */
  async acpConnect(signal?: AbortSignal): Promise<{ connectionId: string; sessionToken: string | null }> {
    const data = await this.request('POST', '/api/v1/acp/connect', undefined, signal);
    const connectionId = typeof data['connectionId'] === 'string' ? data['connectionId'] : '';
    if (!connectionId) {
      throw new WorkBuddyGatewayError('BAD_REQUEST', 'ACP 连接未返回 connectionId');
    }
    return {
      connectionId,
      sessionToken: typeof data['sessionToken'] === 'string' ? data['sessionToken'] : null,
    };
  }

  /** 每次请求生成唯一 ID；同一毫秒的多轮 prompt 也不能互相串帧。 */
  private nextAcpRequestId(method: string): string {
    acpRequestSeq += 1;
    return `${Date.now()}-${acpRequestSeq}-${method}`;
  }

  private async acpRequestEnvelope(
    method: string,
    params: Record<string, unknown>,
    connectionId: string,
    signal?: AbortSignal,
    onResponseProgress?: HttpRequestInit['onResponseProgress'],
  ): Promise<AcpRpcEnvelope> {
    if (!connectionId.trim()) {
      throw new WorkBuddyGatewayError('BAD_REQUEST', 'ACP 请求缺少 connectionId');
    }
    const requestId = this.nextAcpRequestId(method);
    const url = await this.url('/api/v1/acp');
    const response = await this.transport.request('POST', url, {
      headers: {
        ...(await this.headers()),
        'acp-connection-id': connectionId,
        // 上游要求同时接受 JSON 与 SSE，否则 406 Not Acceptable。
        Accept: 'application/json, text/event-stream',
      },
      body: { jsonrpc: '2.0', id: requestId, method, params },
      ...(signal ? { signal } : {}),
      ...(onResponseProgress ? { onResponseProgress } : {}),
    });
    if (response.status >= 400) {
      const error = envelopeBody(response.body);
      throw mapGatewayError({
        status: response.status,
        code: typeof error['code'] === 'string' ? error['code'] : null,
        message: typeof error['message'] === 'string' ? error['message'] : null,
        path: '/api/v1/acp',
      });
    }
    const frames = acpFrames(response.body);
    const responses = frames.filter((frame) => 'id' in frame && ('result' in frame || 'error' in frame));
    const matching = responses.find((frame) => String(frame['id']) === requestId);
    const mismatchedIds = responses
      .filter((frame) => String(frame['id']) !== requestId)
      .map((frame) => String(frame['id']));
    const notifications = (matching ? frames.slice(0, frames.indexOf(matching)) : frames).filter(
      (frame) => !('id' in frame) && typeof frame['method'] === 'string',
    );
    if (!matching || mismatchedIds.length) {
      throw new WorkBuddyGatewayError(
        'ACP_INVALID_RESPONSE',
        `ACP ${method} 的响应与本次 JSON-RPC 请求 ID ${requestId} 不匹配，拒绝当作成功结果`,
        {
          details: {
            method,
            requestId,
            receivedIds: mismatchedIds.slice(0, 8),
            notificationCount: notifications.length,
            kind: 'acp-correlation-failed',
            action: 'retry',
          },
        },
      );
    }
    if (('result' in matching) === ('error' in matching) || !isRecord(matching['result']) && !isRecord(matching['error'])) {
      throw new WorkBuddyGatewayError(
        'ACP_INVALID_RESPONSE',
        `ACP ${method} 返回了无法识别的响应体，拒绝当作成功结果`,
        {
          details: { method, requestId, kind: 'acp-invalid-result', action: 'retry' },
        },
      );
    }
    return { requestId, reply: matching, notifications };
  }

  /** 公开契约保持返回 JSON-RPC reply，但同样执行严格的请求 ID 关联。 */
  async acpRequest(
    method: string,
    params: Record<string, unknown>,
    connectionId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return (await this.acpRequestEnvelope(method, params, connectionId, signal)).reply;
  }

  async acpDisconnect(connectionId: string, signal?: AbortSignal): Promise<void> {
    const url = await this.url('/api/v1/acp');
    const response = await this.transport.request('DELETE', url, {
      headers: { ...(await this.headers()), 'acp-connection-id': connectionId },
      ...(signal ? { signal } : {}),
    });
    if (response.status >= 400) {
      const error = envelopeBody(response.body);
      throw mapGatewayError({
        status: response.status,
        code: typeof error['code'] === 'string' ? error['code'] : null,
        path: '/api/v1/acp',
      });
    }
  }

  /** ACP JSON-RPC：把 -32000 等错误转成明确分类，不再把 error 帧当成功。 */
  private async acpCall(
    method: string,
    params: Record<string, unknown>,
    connectionId: string,
    signal?: AbortSignal,
    onResponseProgress?: HttpRequestInit['onResponseProgress'],
  ): Promise<AcpCallResult> {
    signal?.throwIfAborted();
    const envelope = await this.acpRequestEnvelope(method, params, connectionId, signal, onResponseProgress);
    signal?.throwIfAborted();
    const error = mapAcpRpcError(envelope.reply);
    if (error) throw error;
    return {
      result: isRecord(envelope.reply['result']) ? envelope.reply['result'] : {},
      notifications: envelope.notifications,
    };
  }

  private async loadAcpSession(target: string, cwd: string, connectionId: string, signal?: AbortSignal, onLoad?: () => void) {
    const { result: init } = await this.acpCall('initialize', {
      protocolVersion: 1, clientInfo: { name: 'daex', version: '1' }, capabilities: {},
    }, connectionId, signal);
    const capabilities = isRecord(init['agentCapabilities']) ? init['agentCapabilities'] : {};
    if (capabilities['loadSession'] !== true) {
      throw new WorkBuddyGatewayError('ACP_UNAVAILABLE', 'ACP 不支持 session/load，无法确认原会话；拒绝用新建会话代替',
        { details: { method: 'session/load', kind: 'rebind-required', action: 'rebind' } });
    }
    onLoad?.();
    const { result } = await this.acpCall('session/load', { sessionId: target, cwd, mcpServers: [] }, connectionId, signal);
    const loadedId = typeof result['sessionId'] === 'string' ? result['sessionId'] : '';
    if ('sessionId' in result && loadedId !== target) {
      throw new WorkBuddyGatewayError('SESSION_MISMATCH', 'session/load 返回的会话不是绑定的原会话，拒绝投递并保留原绑定',
        { details: { expected: target, actual: loadedId.slice(0, 200), kind: 'session-binding-conflict', action: 'rebind' } });
    }
    if ('cwd' in result && (typeof result['cwd'] !== 'string' || !sameCwd(result['cwd'], cwd))) {
      throw new WorkBuddyGatewayError('IDENTITY_MISMATCH', 'session/load 返回的 cwd 与原会话不一致', { details: { field: 'cwd' } });
    }
    if (!loadedId) await this.requireListedSession(target, cwd, signal);
    return { result, confirmation: loadedId ? 'echo' as const : 'session-list' as const };
  }

  async getSessionModelOptions(identity: WorkBuddyDispatchIdentity, signal?: AbortSignal, selectedModel?: string) {
    const { cwd, sessionId } = await this.preflight(identity, signal);
    if (!sessionId) throw new WorkBuddyGatewayError('SESSION_MISMATCH', '请选择已授权的原会话');
    const { connectionId } = await this.acpConnect(signal);
    try {
      const { result } = await this.loadAcpSession(sessionId, cwd, connectionId, signal);
      const options = selectedModel
        ? await this.setSessionChoice(result['configOptions'], 'model', selectedModel, sessionId, connectionId, signal)
        : result['configOptions'];
      return acpModelSettings(options);
    } finally {
      await this.acpDisconnect(connectionId, AbortSignal.timeout(2000)).catch(() => undefined);
    }
  }

  private async setSessionChoice(options: unknown, category: 'model' | 'thought_level' | 'mode', value: string,
    sessionId: string, connectionId: string, signal?: AbortSignal) {
    const option = acpSelect(options, category);
    if (!option?.choices.some(({ id }) => id === value)) {
      throw new WorkBuddyGatewayError('BAD_REQUEST', category === 'model'
        ? '所选 WorkBuddy 模型已不可用，请重新选择'
        : category === 'mode' ? 'WorkBuddy 网关未开放所选权限，请在原客户端确认权限。' : '当前 WorkBuddy 模型不支持所选档位');
    }
    if (option.current === value) return options;
    const { result } = await this.acpCall('session/set_config_option', {
      sessionId, configId: option.id, value,
    }, connectionId, signal);
    const updated = result['configOptions'];
    if (acpSelect(updated, category)?.current !== value) {
      throw new WorkBuddyGatewayError('ACP_INVALID_RESPONSE', 'WorkBuddy 未确认所选设置，草稿已保留');
    }
    return updated;
  }

  /**
   * 原会话续接：Jobs 的 sourceSessionId 实测被上游忽略，不要用它当续接证据。
   * 先核对设备/账号/cwd/完整 sessionId，再 initialize 探测 loadSession 能力，
   * 随后 session/load 若回显会话 ID 必须精确匹配；CLI 5.11.3 实测不回显时，
   * 用会话列表复核目标会话与 cwd，确认后才允许发 session/prompt。
   * 任一步失败都不调用 session/new，也不创建 Job，原绑定保持不变。
   */
  async acpResume(input: AcpResumeInput): Promise<AcpResumeResult> {
    const target = input.identity.upstreamSessionId?.trim() ?? '';
    if (!isFullUpstreamId(target)) {
      throw new WorkBuddyGatewayError(
        'IDENTITY_MISMATCH',
        '续接原会话需要完整上游会话 ID，短 ID 或展示名不能寻址',
        { details: { field: 'upstreamSessionId' } },
      );
    }
    let stage: 'setup' | 'load' | 'prompt' = 'setup';
    let connectionId: string | undefined;
    let promptHttp: HttpResponseProgress | null = null;
    try {
      input.onStage?.(stage);
      // 设备、账号引用、cwd、会话存在性统一走 preflight。
      const { cwd, sessionId } = await this.preflight(input.identity, input.signal);
      if (sessionId !== target) {
        throw new WorkBuddyGatewayError('SESSION_MISMATCH', '预检确认的会话与绑定会话不一致', {
          details: { expected: target, actual: sessionId ?? '', kind: 'session-binding-conflict', action: 'rebind' },
        });
      }
      const prompts = (Array.isArray(input.prompt) ? input.prompt : [input.prompt])
        .map((item) => item.trim())
        .filter(Boolean);
      if (!prompts.length) {
        throw new WorkBuddyGatewayError('BAD_REQUEST', '续接 prompt 不能为空');
      }

      ({ connectionId } = await this.acpConnect(input.signal));
      const { result: loaded, confirmation } = await this.loadAcpSession(target, cwd, connectionId, input.signal, () => {
        stage = 'load';
        input.onStage?.(stage);
      });
      let options = loaded['configOptions'];
      const permission = input.permission ?? 'danger-full-access';
      const mode = permission === 'read-only' ? 'plan' : permission === 'workspace-write' ? 'acceptEdits' : 'fullAccess';
      if (input.permission || acpSelect(options, 'mode')?.choices.some(choice => choice.id === mode)) {
        options = await this.setSessionChoice(options, 'mode', mode, target, connectionId, input.signal);
      }
      if (input.model) options = await this.setSessionChoice(options, 'model', input.model, target, connectionId, input.signal);
      if (input.effort) await this.setSessionChoice(options, 'thought_level', input.effort, target, connectionId, input.signal);

      const results: Record<string, unknown>[] = [];
      const outputs: string[] = [];
      const models: WorkBuddyModelReadback[] = [];
      let turns = 0;
      let status: 'succeeded' | 'canceled' = 'succeeded';
      let stopReason = '';
      stage = 'prompt';
      input.onStage?.(stage);
      for (const [index, text] of prompts.entries()) {
        input.signal?.throwIfAborted();
        promptHttp = null;
        let progressFrames = 0;
        const promptCall = await this.acpCall('session/prompt', {
          sessionId: target,
          prompt: [{ type: 'text', text }, ...(index === 0 ? input.images ?? [] : [])
            .map(({ mimeType, data }) => ({ type: 'image', mimeType, data }))],
        }, connectionId, input.signal, (progress) => {
          promptHttp = progress;
          if (progress.matchedReply || progress.sseFrames <= progressFrames) return;
          progressFrames = progress.sseFrames;
          input.onProgress?.({ kind: 'tool', detail: 'acp-frame' });
        });
        if ('sessionId' in promptCall.result && promptCall.result['sessionId'] !== target) {
          throw new WorkBuddyGatewayError('SESSION_MISMATCH', 'session/prompt 返回的会话与原会话不一致', {
            details: { method: 'session/prompt', expected: target },
          });
        }
        // 只接受与本次 JSON-RPC id 对应的 result 帧；通知帧本身不构成终态。
        const reason = typeof promptCall.result['stopReason'] === 'string'
          ? promptCall.result['stopReason'].trim()
          : '';
        if (!reason) {
          throw new WorkBuddyGatewayError(
            'ACP_INVALID_RESPONSE',
            'session/prompt 的有效响应缺少 stopReason，拒绝把空结果标成成功',
            {
              details: {
                method: 'session/prompt',
                kind: 'acp-invalid-result',
                action: 'retry',
                notificationCount: promptCall.notifications.length,
              },
            },
          );
        }
        const { output, models: turnModels } = readTurn(
          promptCall.notifications.filter((frame) => frame['method'] === 'session/update')
            .flatMap((frame) => updateForSession(frame, target)), text,
        );
        outputs.push(output);
        models.push(...turnModels);
        results.push({
          ...promptCall.result,
          output,
          models: turnModels,
          notificationCount: promptCall.notifications.length,
        });
        stopReason = reason;
        if (reason.toLowerCase() === 'cancelled') {
          // 取消不会计为已完成轮次。
          status = 'canceled';
          break;
        }
        if (reason !== 'end_turn') {
          throw new WorkBuddyGatewayError(
            'ACP_INVALID_RESPONSE',
            `session/prompt 返回未认可的 stopReason=${reason}，拒绝当作成功`,
            { details: { method: 'session/prompt', stopReason: reason, action: 'retry' } },
          );
        }
        turns += 1;
      }
      return {
        sessionId: target,
        loadSession: true,
        confirmation,
        turns,
        status,
        stopReason,
        output: outputs.filter(Boolean).join('\n'),
        models,
        results,
      };
    } catch (error) {
      const transportCode = error instanceof Error ? (error.cause as { code?: string } | undefined)?.code : undefined;
      const status = error instanceof WorkBuddyGatewayError ? error.status : null;
      const rpcCode = error instanceof WorkBuddyGatewayError ? error.details['jsonrpcCode'] : undefined;
      const localDeadline = input.signal?.reason instanceof Error && input.signal.reason.name === 'TimeoutError';
      const timeout = localDeadline || (status !== null && [408, 504].includes(status))
        || transportCode === 'ETIMEDOUT' || transportCode === 'UND_ERR_HEADERS_TIMEOUT'
        || (error instanceof Error && /\b(?:timed?\s*out|timeout)\b/i.test(error.message));
      if (!timeout) throw error;
      const codes = { setup: 'ACP_SETUP_TIMEOUT', load: 'ACP_LOAD_TIMEOUT', prompt: 'ACP_PROMPT_TIMEOUT' } as const;
      const description = { setup: '连接及预检', load: '加载原会话', prompt: '执行原会话提示' };
      throw new WorkBuddyGatewayError(codes[stage], `WorkBuddy ACP ${description[stage]}超时`, {
        details: {
          stage, targetSessionId: target, timeoutSource: localDeadline ? 'run-deadline' : 'upstream',
          ...(status === null ? {} : { httpStatus: status }),
          ...(typeof rpcCode === 'number' ? { jsonrpcCode: rpcCode } : {}),
          ...(stage === 'prompt' ? { promptHttp } : {}),
        },
      });
    } finally {
      if (connectionId) await this.acpDisconnect(connectionId, AbortSignal.timeout(2_000)).catch(() => undefined);
    }
  }

  /** 派发 Job：先做身份核对，再受并发上限约束。 */
  async dispatch(input: DispatchWorkBuddyInput): Promise<DispatchWorkBuddyResult> {
    const limit = Math.max(1, this.config.maxConcurrency ?? 1);
    if (this.inFlight.size >= limit) {
      throw new WorkBuddyGatewayError('BUSY', `网关并发已达上限（${limit}），请稍后重试`);
    }
    const token = input.runId.trim();
    if (!token) throw new WorkBuddyGatewayError('BAD_REQUEST', 'runId 不能为空');
    const mode = input.mode ?? (input.identity.upstreamSessionId ? 'resume' : 'new');
    if (mode === 'resume') {
      throw new WorkBuddyGatewayError(
        'BAD_REQUEST',
        '禁止用 POST /jobs 续接原会话：上游会忽略 sourceSessionId 并创建新会话，请走 ACP session/load',
        { details: { method: 'session/load' } },
      );
    }
    const { cwd } = await this.preflight(input.identity);
    // preflight 是异步的：两个并发请求可能在检查时都还没占位，入队前必须再检查一次。
    if (this.inFlight.size >= limit) {
      throw new WorkBuddyGatewayError('BUSY', `网关并发已达上限（${limit}），请稍后重试`);
    }
    this.inFlight.add(token);
    try {
      const body: Record<string, unknown> = {
        prompt: input.prompt,
        cwd,
        name: `daex:${token}`,
      };
      if (input.model) body['model'] = input.model;
      if (input.effort) body['effort'] = input.effort;
      if (input.permissionMode) body['permissionMode'] = input.permissionMode;
      const data = await this.request('POST', '/api/v1/jobs', body, input.signal);
      // 成功派发的 job 常带 status='busy'（生命周期状态），不是错误；错误只由 HTTP 409/429 分类。
      const rawId = typeof data['id'] === 'string' ? data['id'] : (typeof data['jobId'] === 'string' ? data['jobId'] : '');
      const responseSessionId = typeof data['sessionId'] === 'string' ? data['sessionId'] : null;
      // 实测 /jobs 返回 8 位短 id + 完整 sessionId；两者都可寻址，优先用完整 sessionId 停止。
      const jobId = typeof data['fullId'] === 'string'
        ? data['fullId']
        : (responseSessionId && isFullUpstreamId(responseSessionId) ? responseSessionId : rawId);
      if (!isUsableJobId(jobId)) {
        throw new WorkBuddyGatewayError(
          'IDENTITY_MISMATCH',
          '上游未返回可用于寻址的 Job ID，无法安全停止指定 run',
          { details: { field: 'jobId' } },
        );
      }
      this.jobsByRun.set(token, jobId);
      return {
        jobId,
        sessionId: responseSessionId,
        mode,
      };
    } finally {
      this.inFlight.delete(token);
    }
  }

  /** 停止指定 run：先读取 Job 详情做 runId + 完整 jobId 双重比对，不匹配绝不发停止请求。 */
  async stop(input: StopWorkBuddyInput): Promise<{ stopped: true; jobId: string }> {
    const expected = this.jobsByRun.get(input.runId.trim());
    if (!expected || expected !== input.jobId) {
      throw new WorkBuddyGatewayError('IDENTITY_MISMATCH', 'runId 与完整 jobId 不匹配，停止操作已中止', {
        details: { kind: 'stop-target-mismatch', action: 'none' },
      });
    }
    if (!isUsableJobId(input.jobId)) {
      throw new WorkBuddyGatewayError('IDENTITY_MISMATCH', '有效 jobId 才能用于停止', {
        details: { field: 'jobId' },
      });
    }
    const detail = await this.request('GET', `/api/v1/jobs/${encodeURIComponent(input.jobId)}`);
    const jobName = typeof detail['name'] === 'string' ? detail['name'] : '';
    const detailId = typeof detail['id'] === 'string' ? detail['id'] : '';
    const detailSessionId = typeof detail['sessionId'] === 'string' ? detail['sessionId'] : '';
    if (detailId && detailId !== input.jobId && detailSessionId !== input.jobId) {
      throw new WorkBuddyGatewayError('IDENTITY_MISMATCH', 'Job 详情 ID 与请求不一致，停止操作已中止');
    }
    if (jobName && jobName !== `daex:${input.runId}`) {
      throw new WorkBuddyGatewayError('IDENTITY_MISMATCH', 'Job 不属于指定 run，停止操作已中止', {
        details: { kind: 'stop-target-mismatch', action: 'none' },
      });
    }
    await this.request('POST', `/api/v1/jobs/${encodeURIComponent(input.jobId)}/stop`);
    return { stopped: true, jobId: input.jobId };
  }

  /** Jobs SSE：断线后按 resolver 重新订阅一次，并按事件 ID 去重。 */
  async *subscribeJobs(options: { signal?: AbortSignal; reconnect?: boolean } = {}): AsyncIterable<SseEvent> {
    const maxAttempts = options.reconnect === false ? 1 : 2;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const url = await this.url('/api/v1/jobs/events');
      try {
        for await (const event of this.transport.stream(url, { headers: await this.headers(), ...(options.signal ? { signal: options.signal } : {}) })) {
          const key = event.id ?? `${event.event ?? ''}:${event.data}`;
          if (this.seenEvents.has(key)) continue;
          this.seenEvents.add(key);
          yield event;
        }
        return;
      } catch (error) {
        const mapped = error instanceof WorkBuddyGatewayError ? error : mapNetworkError(error, '/api/v1/jobs/events');
        if (attempt >= maxAttempts - 1 || mapped.code === 'AUTH_REQUIRED' || mapped.code === 'AUTH_INVALID') {
          throw mapped.code === 'DISCONNECTED'
            ? mapped
            : new WorkBuddyGatewayError('DISCONNECTED', mapped.message, { details: { cause: mapped.code } });
        }
      }
    }
  }
}
