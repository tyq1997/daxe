import { randomBytes } from 'node:crypto';
import { WorkBuddyGatewayError, type WorkBuddyGatewayErrorCode } from '@daex/adapters';
import { redactSecrets } from '../secrets/crypto.ts';

/**
 * TAN-11085：WorkBuddy 开放平台（云）契约。
 *
 * 事实来源（2026-12-05 手动核对）：https://open.workbuddy.cn/docs/openapi
 * 这里只描述官方 Open API，不与本机 `codebuddy --serve` 的 CLI HTTP Beta 混用。
 *
 * 重要边界：
 * - 桌面扫码登录 ≠ 第三方应用 OAuth 2.1 授权；云 API 必须有已注册的第三方应用
 *   clientId/clientSecret 和用户对应用的授权回调。
 * - 官方页面未给出 revoke 端点；本模块只做本地凭据撤销，不宣称远端 token 已失效。
 * - PC localassistant 是“当前用户的在线 PC 助理”，官方接口没有指定历史会话 ID 的参数，
 *   因此不承诺精准续接某条历史会话；需要确定会话时用云端 tasks + ACP task_id。
 */

export const WORKBUDDY_CLOUD_DOCS = 'https://open.workbuddy.cn/docs/openapi' as const;
export const WORKBUDDY_CLOUD_HOST = 'https://www.workbuddy.cn' as const;

export const WORKBUDDY_CLOUD_ENDPOINTS = {
  authorize: '/openapi/v2/authorize',
  token: '/openapi/v2/token',
  profile: '/openapi/v2/user/profile',
  tasks: '/openapi/v2/tasks',
  localAssistant: '/openapi/v2/localassistant',
  localAssistantMessage: '/openapi/v2/localassistant/message',
} as const;

export const WORKBUDDY_CLOUD_SCOPES = {
  profileRead: 'user.profile.readable',
  contactRead: 'user.contact.readable',
  taskRead: 'user.task.readable',
  taskInvoke: 'user.task.invokable',
  localAssistantRead: 'user.localassistant.readable',
  localAssistantInvoke: 'user.localassistant.invokable',
  creditExchange: 'user.credit.exchange',
} as const;

export const WORKBUDDY_CLOUD_TASK_SCOPES = [
  WORKBUDDY_CLOUD_SCOPES.taskRead,
  WORKBUDDY_CLOUD_SCOPES.taskInvoke,
] as const;

export const WORKBUDDY_CLOUD_TASK_TERMINAL_STATES = [
  'completed',
  'failed',
  'archived',
  'deleted',
] as const;
export type WorkBuddyCloudTaskTerminalState = (typeof WORKBUDDY_CLOUD_TASK_TERMINAL_STATES)[number];

/** “云任务”和“PC 助理”必须在界面、文档与错误提示里分开显示。 */
export const WORKBUDDY_CLOUD_MODES = [
  {
    id: 'cloud-task' as const,
    label: '云端任务',
    shortLabel: '云任务',
    platformId: 'workbuddy-cloud',
    scopes: [...WORKBUDDY_CLOUD_TASK_SCOPES],
    capability: '创建云端任务、按 task_id 继续、查询终态与 ACP 票据',
    limitation: '需要第三方应用 OAuth 授权；ACP token 仅用于该任务通道，过期后按 task_id 重查',
  },
  {
    id: 'pc-assistant' as const,
    label: 'PC 助理',
    shortLabel: 'PC 助理',
    platformId: 'workbuddy-localassistant',
    scopes: [
      WORKBUDDY_CLOUD_SCOPES.localAssistantRead,
      WORKBUDDY_CLOUD_SCOPES.localAssistantInvoke,
    ],
    capability: '查询在线状态、发送普通文本/审批回复、按 message_id 增量查消息',
    limitation: '接口不提供“指定历史会话 ID”参数，不能承诺精准续接某条历史会话',
  },
] as const;

export type WorkBuddyCloudModeId = (typeof WORKBUDDY_CLOUD_MODES)[number]['id'];

export function cloudMode(id: WorkBuddyCloudModeId): (typeof WORKBUDDY_CLOUD_MODES)[number] {
  const mode = WORKBUDDY_CLOUD_MODES.find((item) => item.id === id);
  if (!mode) throw new WorkBuddyGatewayError('BAD_REQUEST', `未知 WorkBuddy 模式：${id}`);
  return mode;
}

/** 配置只放非敏感项；clientSecret 与 token 必须走 vault 引用。 */
export interface WorkBuddyCloudConfig {
  enabled: boolean;
  /** 可注入假上游地址；生产为 https://www.workbuddy.cn。 */
  baseUrl: string;
  clientId: string;
  /** SecretVault 中的条目 ID，明文 client_secret 不进入配置对象。 */
  clientSecretRef: string;
  redirectUri: string;
  /** 实际向授权页请求的 scope；必须是应用已绑定 scope 的子集。 */
  scopes: string[];
  /** 查询终态时的最大轮询次数与间隔（测试可设为 0）。 */
  poll?: { maxAttempts?: number; intervalMs?: number };
}

export interface WorkBuddyCloudCredentialRecord {
  /** 用户可见标签；与保险库内部条目名分离，避免超长标签触发 label 长度限制。 */
  label?: string;
  status: 'pending' | 'authorized' | 'revoked';
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  scope?: string;
  openId?: string;
  connectionId?: string;
  updatedAt?: string;
}

export interface CloudOAuthState {
  state: string;
  accountRef: string;
  redirectUri: string;
  scopes: string[];
  createdAt: number;
  expiresAt: number;
}

export interface CloudOAuthStateStore {
  save(state: CloudOAuthState): void;
  consume(state: string): CloudOAuthState | null;
}

export interface CloudCredentialStore {
  /** label 是用户显示标签；内部保险库条目名由实现生成，不受用户输入长度约束。 */
  create(label: string): string;
  read(accountRef: string): WorkBuddyCloudCredentialRecord | null;
  write(accountRef: string, record: WorkBuddyCloudCredentialRecord): void;
  delete(accountRef: string): void;
}

export interface CloudHttpRequestInit {
  headers: Record<string, string>;
  /** body 可以是已编码字符串（ OAuth 表单），也可以是对象（JSON API）。 */
  body?: string | Record<string, unknown>;
  signal?: AbortSignal;
}

export interface CloudHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

export interface CloudSseEvent {
  id?: string;
  event?: string;
  data: string;
}

export interface CloudSseStream {
  headers: Record<string, string>;
  events: AsyncIterable<CloudSseEvent>;
}

/** 传输层只做 HTTP/SSE 编解码；凭据注入与业务语义留在客户端。 */
export interface CloudTransport {
  request(method: string, url: string, init: CloudHttpRequestInit): Promise<CloudHttpResponse>;
  stream(url: string, init: CloudHttpRequestInit): Promise<CloudSseStream>;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function headerValue(headers: Record<string, string>, name: string): string {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return '';
}

export function newOAuthState(now: number, ttlMs = 10 * 60_000): CloudOAuthState {
  const state = `${randomBytes(24).toString('base64url')}.${now.toString(36)}`;
  return {
    state,
    accountRef: '',
    redirectUri: '',
    scopes: [],
    createdAt: now,
    expiresAt: now + ttlMs,
  };
}

/** 错误、日志与 details 一律不携带 token/code/secret；最后一层用红字兜底。 */
export function redactCloudText(value: string): string {
  return redactSecrets(value)
    .replace(/\b(?:code|state|refresh_token|access_token|task_ticket)\s*[:=]\s*['"]?[^'"\s,}&]+/gi, '$1=***')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, 'jwt-***')
    .slice(0, 2000);
}

export function cloudError(
  code: WorkBuddyGatewayErrorCode,
  message: string,
  details: Record<string, unknown> = {},
  status: number | null = null,
): WorkBuddyGatewayError {
  const safeDetails: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details)) {
    if (typeof value === 'string') safeDetails[key] = redactCloudText(value);
    else if (typeof value === 'number' || typeof value === 'boolean' || value === null) safeDetails[key] = value;
  }
  return new WorkBuddyGatewayError(code, redactCloudText(message), {
    ...(status === null ? {} : { status }),
    details: safeDetails,
  });
}
