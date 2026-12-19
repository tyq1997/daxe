import { randomUUID } from 'node:crypto';
import {
  mapAcpRpcError,
  WorkBuddyGatewayError,
  type WorkBuddyGatewayErrorCode,
} from '@daex/adapters';
import type { AgentConnectionService } from '../agent-connections/service.ts';
import type { SecretVault } from '../secrets/vault.ts';
import {
  cloudError,
  type CloudCredentialStore,
  type CloudHttpRequestInit,
  type CloudOAuthStateStore,
  type CloudTransport,
  type WorkBuddyCloudConfig,
  type WorkBuddyCloudCredentialRecord,
  headerValue,
  isRecord,
  newOAuthState,
  redactCloudText,
  WORKBUDDY_CLOUD_ENDPOINTS,
  WORKBUDDY_CLOUD_MODES,
  WORKBUDDY_CLOUD_SCOPES,
  WORKBUDDY_CLOUD_TASK_SCOPES,
  WORKBUDDY_CLOUD_TASK_TERMINAL_STATES,
} from './contracts.ts';

const TOKEN_SKEW_MS = 60_000;

export interface CloudTaskRecord {
  taskId: string;
  status: string;
  name?: string;
  link?: string;
  token?: string;
  expireAt?: number;
  sandboxLink?: string;
  sandboxDataLink?: string;
}

export interface WorkBuddyCloudTaskView {
  taskId: string;
  status: string;
  name: string | null;
  link: string | null;
  tokenExpiresAt: number | null;
  sandboxLink: string | null;
  sandboxDataLink: string | null;
}

export interface WorkBuddyCloudAccountView {
  accountRef: string;
  /** 用户显示标签，来自凭据记录；内部保险库条目名不对外暴露。 */
  label: string | null;
  status: 'pending' | 'authorized' | 'revoked';
  scope: string | null;
  openId: string | null;
  expiresAt: number | null;
  connectionId: string | null;
}

export interface WorkBuddyCloudServiceDeps {
  config: WorkBuddyCloudConfig;
  transport: CloudTransport;
  credentials: CloudCredentialStore;
  stateStore: CloudOAuthStateStore;
  /** 只解析 vault 中的应用密钥；明文不进入 config、日志或错误。 */
  secretResolver: Pick<SecretVault, 'resolve'>;
  connections?: Pick<AgentConnectionService, 'bind' | 'setGatewayState' | 'remove'> &
    Partial<Pick<AgentConnectionService, 'list'>>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface CreateCloudAccountInput {
  /** 必须是当前身份可见的既有 Agent；账号创建时即建立云连接绑定。 */
  agentId: string;
  label: string;
  deviceId?: string;
  cwd?: string;
}

export interface CreateCloudTaskInput {
  accountRef: string;
  prompt: string;
  name?: string;
  agentId?: string;
  deviceId?: string;
  cwd?: string;
}

export interface ContinueCloudTaskInput {
  accountRef: string;
  taskId: string;
  prompt: string;
}

export interface CloudContinueResult {
  taskId: string;
  status: 'succeeded' | 'canceled';
  stopReason: string;
  output: string;
  connectionId: string | null;
}

function parseTask(body: unknown): CloudTaskRecord | null {
  if (!isRecord(body)) return null;
  const taskId = typeof body['task_id'] === 'string' ? body['task_id'].trim() : '';
  if (!taskId) return null;
  return {
    taskId,
    status: typeof body['status'] === 'string' ? body['status'] : '',
    ...(typeof body['name'] === 'string' ? { name: body['name'] } : {}),
    ...(typeof body['link'] === 'string' ? { link: body['link'] } : {}),
    ...(typeof body['token'] === 'string' ? { token: body['token'] } : {}),
    ...(typeof body['expire_at'] === 'number' ? { expireAt: body['expire_at'] } : {}),
    ...(typeof body['sandboxLink'] === 'string' ? { sandboxLink: body['sandboxLink'] } : {}),
    ...(typeof body['sandboxDataLink'] === 'string' ? { sandboxDataLink: body['sandboxDataLink'] } : {}),
  };
}

function taskView(task: CloudTaskRecord): WorkBuddyCloudTaskView {
  return {
    taskId: task.taskId,
    status: task.status,
    name: task.name ?? null,
    link: task.link ?? null,
    tokenExpiresAt: task.expireAt ?? null,
    sandboxLink: task.sandboxLink ?? null,
    sandboxDataLink: task.sandboxDataLink ?? null,
  };
}

function scopesOf(value: string | undefined): string[] {
  return (value ?? '').split(/\s+/).map((item) => item.trim()).filter(Boolean);
}

function hasScopes(granted: string[] | undefined, required: readonly string[]): boolean {
  if (!granted) return true;
  return required.every((scope) => granted.includes(scope));
}

function errorFromResponse(status: number, body: unknown, path: string): WorkBuddyGatewayError {
  const envelope = isRecord(body) ? (isRecord(body['error']) ? body['error'] : body) : {};
  const code = typeof envelope['code'] === 'string' ? envelope['code'] : '';
  const message = typeof envelope['message'] === 'string' ? envelope['message'] : '';
  if (code === 'insufficient_scope' || status === 403) {
    return cloudError(
      'CLOUD_SCOPE_INSUFFICIENT',
      '当前授权缺少该操作所需 scope；请重新授权并勾选对应权限',
      { path, upstreamCode: code || 'insufficient_scope' },
      status,
    );
  }
  if (code === 'invalid_grant' && status === 400) {
    return cloudError(
      'CLOUD_REFRESH_EXPIRED',
      'refresh_token 已失效，请重新走第三方应用授权；桌面扫码登录不能替代授权',
      { path },
      status,
    );
  }
  if (status === 401) {
    return cloudError('CLOUD_TOKEN_EXPIRED', 'Open API token 无效或已过期，请重新授权', { path }, status);
  }
  if (status === 429) {
    return cloudError('BAD_REQUEST', '上游请求超频，请稍后重试', { path }, status);
  }
  return cloudError(
    'BAD_REQUEST',
    message || `WorkBuddy Open API 返回 HTTP ${status}`,
    { path, upstreamCode: code },
    status,
  );
}

/**
 * TAN-11085：WorkBuddy 开放平台客户端。
 *
 * 注入面：config（非敏感）、transport、credential store、OAuth state store、
 * vault 解析器与 AgentConnectionService；任何一项都可替换为测试实现。
 */
export class WorkBuddyCloudService {
  private readonly config: WorkBuddyCloudConfig;
  private readonly transport: CloudTransport;
  private readonly credentials: CloudCredentialStore;
  private readonly stateStore: CloudOAuthStateStore;
  private readonly secretResolver: Pick<SecretVault, 'resolve'>;
  private readonly connections?: Pick<AgentConnectionService, 'bind' | 'setGatewayState' | 'remove'> &
    Partial<Pick<AgentConnectionService, 'list'>>;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly refreshing = new Map<string, Promise<string>>();

  constructor(deps: WorkBuddyCloudServiceDeps) {
    this.config = deps.config;
    this.transport = deps.transport;
    this.credentials = deps.credentials;
    this.stateStore = deps.stateStore;
    this.secretResolver = deps.secretResolver;
    this.connections = deps.connections;
    this.now = deps.now ?? (() => Date.now());
    this.sleep = deps.sleep ?? (async (ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private requireConfig(): WorkBuddyCloudConfig {
    if (!this.config.enabled) {
      throw cloudError(
        'CLOUD_DISABLED',
        'WorkBuddy 云 Open API 未启用：请设置 DAEX_WORKBUDDY_CLOUD_ENABLED=1，并填写 clientId、clientSecretRef、redirectUri、scopes；桌面扫码登录不算第三方应用授权',
      );
    }
    const missing = [
      ['baseUrl', this.config.baseUrl],
      ['clientId', this.config.clientId],
      ['clientSecretRef', this.config.clientSecretRef],
      ['redirectUri', this.config.redirectUri],
      ['scopes', this.config.scopes.join(' ')],
    ].filter(([, value]) => !value).map(([key]) => key);
    if (missing.length) {
      throw cloudError('CLOUD_CONFIG_INVALID', `WorkBuddy 云配置缺少：${missing.join('、')}`, {
        fields: missing.join(','),
      });
    }
    const base = new URL(this.config.baseUrl);
    const redirect = new URL(this.config.redirectUri);
    if (!/^https?:$/.test(base.protocol) || !/^https?:$/.test(redirect.protocol)) {
      throw cloudError('CLOUD_CONFIG_INVALID', 'baseUrl 与 redirectUri 必须是 http(s) URL');
    }
    return this.config;
  }

  private url(path: string): string {
    return `${this.config.baseUrl.replace(/\/+$/, '')}${path}`;
  }

  private clientSecret(): string {
    try {
      return this.secretResolver.resolve(this.config.clientSecretRef);
    } catch {
      throw cloudError(
        'CLOUD_CONFIG_INVALID',
        'client_secret 引用不可用：请先在凭据保险库保存应用密钥，并在配置中填写其引用 ID',
      );
    }
  }

  private requireAccount(accountRef: string): WorkBuddyCloudCredentialRecord {
    const record = this.credentials.read(accountRef.trim());
    if (!record) {
      throw cloudError('CLOUD_REVOKED', '账号凭据引用不存在或已撤销，请重新创建云连接并授权', {
        accountRef,
      });
    }
    if (record.status === 'revoked') {
      throw cloudError('CLOUD_REVOKED', '该云连接已撤销，请重新授权后再操作', { accountRef });
    }
    return record;
  }

  /**
   * 创建云账号时通过公开连接服务建立绑定：后续 authorize/tasks 以
   * agent_connections 为可见性边界，不允许调用方手工补写绑定记录。
   * 绑定中途失败会删除刚创建的凭据引用，避免留下孤儿账号。
   */
  createAccount(input: CreateCloudAccountInput): WorkBuddyCloudAccountView {
    this.requireConfig();
    const agentId = input.agentId?.trim() ?? '';
    const label = input.label?.trim() ?? '';
    if (!agentId) throw cloudError('BAD_REQUEST', '创建云账号必须指定 agentId');
    if (!label) throw cloudError('BAD_REQUEST', '账号标签不能为空');
    if (!this.connections) {
      throw cloudError('CLOUD_CONFIG_INVALID', '云账号创建缺少 AgentConnectionService 绑定入口');
    }
    const accountRef = this.credentials.create(label);
    let boundId = '';
    try {
      const bound = this.connections.bind({
        agentId,
        platformId: 'workbuddy-cloud',
        deviceId: input.deviceId?.trim() || 'cloud',
        accountRef,
        cwd: input.cwd ?? '',
        sessionKey: `cloud:account:${accountRef}`,
      });
      boundId = bound.id;
      const record = this.credentials.read(accountRef);
      if (!record) throw cloudError('CLOUD_REVOKED', '刚创建的云账号凭据不可读，请重试');
      this.credentials.write(accountRef, { ...record, connectionId: boundId });
      return this.viewAccount(accountRef);
    } catch (error) {
      // 绑定之后的读/写失败也必须完整补偿，否则会留下无凭据的孤儿连接。
      try {
        this.credentials.delete(accountRef);
      } catch {
        // 补偿阶段不覆盖原始错误；凭据存储自身保证 delete 幂等。
      }
      if (boundId) {
        try {
          this.connections.remove(boundId);
        } catch {
          // 同上：优先抛出触发回滚的业务错误。
        }
      }
      throw error;
    }
  }

  viewAccount(accountRef: string): WorkBuddyCloudAccountView {
    const record = this.requireAccount(accountRef.trim());
    return {
      accountRef: accountRef.trim(),
      label: record.label ?? null,
      status: record.status,
      scope: record.scope ?? null,
      openId: record.openId ?? null,
      expiresAt: record.expiresAt ?? null,
      connectionId: record.connectionId ?? null,
    };
  }

  /** 返回浏览器授权页 URL；state 与 accountRef/redirectUri/scope 绑定，防 CSRF 与误绑账号。 */
  createAuthorizationUrl(accountRef: string): {
    url: string;
    state: string;
    expiresAt: number;
  } {
    const config = this.requireConfig();
    this.requireAccount(accountRef);
    const state = {
      ...newOAuthState(this.now()),
      accountRef: accountRef.trim(),
      redirectUri: config.redirectUri,
      scopes: [...config.scopes],
    };
    this.stateStore.save(state);
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: config.clientId,
      redirect_uri: config.redirectUri,
      scope: config.scopes.join(' '),
      state: state.state,
    });
    return {
      url: `${this.url(WORKBUDDY_CLOUD_ENDPOINTS.authorize)}?${query.toString()}`,
      state: state.state,
      expiresAt: state.expiresAt,
    };
  }

  /** 回调处理：先校验 state，再区分用户取消、错误与成功换 token。 */
  async completeAuthorization(input: {
    state: string;
    code?: string;
    error?: string;
    errorDescription?: string;
  }): Promise<WorkBuddyCloudAccountView> {
    const config = this.requireConfig();
    const saved = this.stateStore.consume(input.state?.trim() ?? '');
    if (!saved) {
      throw cloudError('CLOUD_STATE_MISMATCH', 'OAuth state 不匹配或已被使用，拒绝绑定回调', {
        state: input.state?.slice(0, 80) ?? '',
      });
    }
    if (this.now() >= saved.expiresAt) {
      throw cloudError('CLOUD_STATE_EXPIRED', 'OAuth state 已过期，请从 Daxe 重新开始授权');
    }
    if (input.error || !input.code) {
      throw cloudError(
        'CLOUD_CONSENT_CANCELED',
        input.error === 'access_denied'
          ? '用户取消了 WorkBuddy 第三方应用授权，未保存任何凭据'
          : '授权回调未返回 code，未保存任何凭据',
        { upstreamCode: (input.error ?? 'missing_code').slice(0, 80) },
      );
    }
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: input.code,
      redirect_uri: saved.redirectUri,
      client_id: config.clientId,
      client_secret: this.clientSecret(),
    });
    const response = await this.transport.request('POST', this.url(WORKBUDDY_CLOUD_ENDPOINTS.token), {
      headers: { Accept: 'application/json' },
      body: body.toString(),
    });
    if (response.status >= 400) throw errorFromResponse(response.status, response.body, '/openapi/v2/token');
    const token = isRecord(response.body) ? response.body : {};
    const accessToken = typeof token['access_token'] === 'string' ? token['access_token'] : '';
    if (!accessToken) {
      throw cloudError('CLOUD_CONFIG_INVALID', '授权换取 token 的响应缺少 access_token');
    }
    const previous = this.credentials.read(saved.accountRef);
    const record: WorkBuddyCloudCredentialRecord = {
      // 保留 createAccount 写入的用户标签与 connectionId，授权后不能丢绑定。
      ...(previous ?? {}),
      status: 'authorized',
      accessToken,
      refreshToken: typeof token['refresh_token'] === 'string' ? token['refresh_token'] : undefined,
      expiresAt: this.now() + (typeof token['expires_in'] === 'number' ? token['expires_in'] * 1000 : 0),
      scope: typeof token['scope'] === 'string' ? token['scope'] : saved.scopes.join(' '),
      openId: typeof token['open_id'] === 'string' ? token['open_id'] : undefined,
      updatedAt: new Date(this.now()).toISOString(),
    };
    this.credentials.write(saved.accountRef, record);
    return this.viewAccount(saved.accountRef);
  }

  private async refreshToken(accountRef: string): Promise<string> {
    const config = this.requireConfig();
    const existing = this.refreshing.get(accountRef);
    if (existing) return existing;
    const task = (async () => {
      const record = this.requireAccount(accountRef);
      if (!record.refreshToken) {
        throw cloudError('CLOUD_REFRESH_EXPIRED', '没有 refresh_token，请重新完成第三方应用授权', {
          accountRef,
        });
      }
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: record.refreshToken,
        client_id: config.clientId,
        client_secret: this.clientSecret(),
      });
      const response = await this.transport.request('POST', this.url(WORKBUDDY_CLOUD_ENDPOINTS.token), {
        headers: { Accept: 'application/json' },
        body: body.toString(),
      });
      if (response.status >= 400) {
        if (response.status === 400 || response.status === 401) {
          this.credentials.delete(accountRef);
        }
        throw errorFromResponse(response.status, response.body, '/openapi/v2/token');
      }
      const token = isRecord(response.body) ? response.body : {};
      const accessToken = typeof token['access_token'] === 'string' ? token['access_token'] : '';
      if (!accessToken) throw cloudError('CLOUD_REFRESH_EXPIRED', '刷新响应缺少 access_token');
      const next: WorkBuddyCloudCredentialRecord = {
        ...record,
        status: 'authorized',
        accessToken,
        refreshToken: typeof token['refresh_token'] === 'string' ? token['refresh_token'] : record.refreshToken,
        expiresAt: this.now() + (typeof token['expires_in'] === 'number' ? token['expires_in'] * 1000 : 0),
        scope: typeof token['scope'] === 'string' ? token['scope'] : record.scope,
        openId: typeof token['open_id'] === 'string' ? token['open_id'] : record.openId,
        updatedAt: new Date(this.now()).toISOString(),
      };
      this.credentials.write(accountRef, next);
      return accessToken;
    })().finally(() => this.refreshing.delete(accountRef));
    this.refreshing.set(accountRef, task);
    return task;
  }

  private async accessToken(accountRef: string): Promise<string> {
    const key = accountRef.trim();
    const record = this.requireAccount(key);
    if (
      record.accessToken &&
      record.expiresAt &&
      record.expiresAt > this.now() + TOKEN_SKEW_MS
    ) {
      return record.accessToken;
    }
    if (record.accessToken && !record.refreshToken) {
      throw cloudError('CLOUD_TOKEN_EXPIRED', 'token 已过期且没有 refresh_token，请重新授权', {
        accountRef: key,
      });
    }
    return this.refreshToken(key);
  }

  private async apiRequest(
    accountRef: string,
    method: string,
    path: string,
    requiredScopes: readonly string[],
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    const record = this.requireAccount(accountRef);
    if (!hasScopes(scopesOf(record.scope), requiredScopes)) {
      throw cloudError('CLOUD_SCOPE_INSUFFICIENT', '当前授权 scope 不足，请重新授权并勾选所需权限', {
        required: requiredScopes.join(' '),
      });
    }
    const token = await this.accessToken(accountRef);
    const init: CloudHttpRequestInit = {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      ...(body === undefined ? {} : { body }),
    };
    const response = await this.transport.request(method, this.url(path), init);
    if (response.status >= 400) throw errorFromResponse(response.status, response.body, path);
    return response.body;
  }

  async createTask(input: CreateCloudTaskInput): Promise<WorkBuddyCloudTaskView> {
    if (!input.prompt.trim()) throw cloudError('BAD_REQUEST', '云任务 prompt 不能为空');
    const body = await this.apiRequest(
      input.accountRef,
      'POST',
      WORKBUDDY_CLOUD_ENDPOINTS.tasks,
      [WORKBUDDY_CLOUD_SCOPES.taskInvoke],
      { prompt: input.prompt, ...(input.name?.trim() ? { name: input.name.trim() } : {}) },
    );
    const task = parseTask(body);
    if (!task) throw cloudError('CLOUD_TASK_FAILED', '创建云端任务响应缺少 task_id');
    // 新账号在 createAccount 时已绑定；这里只兼容旧账号引用，不重复建连接。
    if (input.agentId && this.connections && !this.credentials.read(input.accountRef)?.connectionId) {
      const bound = this.connections.bind({
        agentId: input.agentId,
        platformId: 'workbuddy-cloud',
        deviceId: input.deviceId?.trim() || 'cloud',
        accountRef: input.accountRef.trim(),
        cwd: input.cwd ?? '',
        sessionKey: `cloud:${task.taskId}`,
        upstreamSessionId: task.taskId,
      });
      const record = this.requireAccount(input.accountRef);
      this.credentials.write(input.accountRef, { ...record, connectionId: bound.id });
    }
    return taskView(task);
  }

  /** 内部完整记录：ACP ticket 只在这里读取，绝不进入对外任务视图。 */
  private async taskRecord(accountRef: string, taskId: string): Promise<CloudTaskRecord> {
    const id = taskId.trim();
    if (!id) throw cloudError('BAD_REQUEST', 'task_id 不能为空');
    const body = await this.apiRequest(
      accountRef,
      'GET',
      `${WORKBUDDY_CLOUD_ENDPOINTS.tasks}/${encodeURIComponent(id)}`,
      [WORKBUDDY_CLOUD_SCOPES.taskRead],
    );
    const task = parseTask(body);
    if (!task || task.taskId !== id) {
      throw cloudError('CLOUD_TASK_FAILED', '查询云端任务返回的 task_id 与请求不一致', {
        expected: id,
      });
    }
    return task;
  }

  async getTask(accountRef: string, taskId: string): Promise<WorkBuddyCloudTaskView> {
    return taskView(await this.taskRecord(accountRef, taskId));
  }

  /**
   * 从同一次按 task_id 校验的响应里成对取 link/token。
   * 官方查询表中 expire_at 非必填，缺失时只表示不知道到期时间，不影响建连。
   */
  private async acpTicket(
    accountRef: string,
    taskId: string,
  ): Promise<{ link: string; token: string; expiresAt: number | null }> {
    const task = await this.taskRecord(accountRef, taskId);
    if (!task.link || !task.token) {
      throw cloudError(
        'CLOUD_ACP_TICKET_MISSING',
        'ACP link/token 缺失；请按 task_id 重新查询云端任务获取新票据后重试',
        { taskId },
      );
    }
    return { link: task.link, token: task.token, expiresAt: task.expireAt ?? null };
  }

  async waitForTerminalStatus(
    accountRef: string,
    taskId: string,
    options: { maxAttempts?: number; intervalMs?: number } = {},
  ): Promise<WorkBuddyCloudTaskView> {
    const maxAttempts = Math.max(1, options.maxAttempts ?? this.config.poll?.maxAttempts ?? 20);
    const intervalMs = Math.max(0, options.intervalMs ?? this.config.poll?.intervalMs ?? 1000);
    let last: WorkBuddyCloudTaskView | null = null;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      last = await this.getTask(accountRef, taskId);
      if (WORKBUDDY_CLOUD_TASK_TERMINAL_STATES.includes(
        last.status as (typeof WORKBUDDY_CLOUD_TASK_TERMINAL_STATES)[number],
      )) {
        return last;
      }
      if (attempt < maxAttempts - 1 && intervalMs) await this.sleep(intervalMs);
    }
    return last as WorkBuddyCloudTaskView;
  }

  /** 按 task_id 继续：ACP session/load 复用原会话 ID，不新建同名会话。 */
  async continueTask(input: ContinueCloudTaskInput): Promise<CloudContinueResult> {
    const taskId = input.taskId.trim();
    if (!taskId) throw cloudError('BAD_REQUEST', 'task_id 不能为空');
    if (!input.prompt.trim()) throw cloudError('BAD_REQUEST', '续接 prompt 不能为空');
    const record = this.requireAccount(input.accountRef);
    if (!hasScopes(scopesOf(record.scope), WORKBUDDY_CLOUD_TASK_SCOPES)) {
      throw cloudError('CLOUD_SCOPE_INSUFFICIENT', '云任务续接需要 task.readable 与 task.invokable scope');
    }
    let ticket = await this.acpTicket(input.accountRef, taskId);
    // expire_at 是官方可选字段：缺失时照常建连；只有明确过期才主动换票。
    if (ticket.expiresAt !== null && ticket.expiresAt * 1000 <= this.now()) {
      ticket = await this.acpTicket(input.accountRef, taskId);
    }
    let result: { taskId: string; status: 'succeeded' | 'canceled'; stopReason: string; output: string };
    try {
      result = await this.acpTurn(ticket.link, ticket.token, taskId, input.prompt);
    } catch (error) {
      // ACP 票据失效（SSE 401 或 JSON-RPC AUTH_REQUIRED）：按 task_id 换一次新票据后重试。
      if (!(error instanceof WorkBuddyGatewayError) || error.code !== 'CLOUD_ACP_TICKET_MISSING') throw error;
      const refreshed = await this.acpTicket(input.accountRef, taskId);
      result = await this.acpTurn(refreshed.link, refreshed.token, taskId, input.prompt);
    }
    return { ...result, connectionId: record.connectionId ?? null };
  }

  private async acpTurn(
    link: string,
    ticket: string,
    taskId: string,
    prompt: string,
  ): Promise<{ taskId: string; status: 'succeeded' | 'canceled'; stopReason: string; output: string }> {
    const abort = new AbortController();
    try {
      const stream = await this.transport.stream(link, {
        headers: { Authorization: `Bearer ${ticket}`, Accept: 'text/event-stream' },
        signal: abort.signal,
      });
      const connectionId = headerValue(stream.headers, 'acp-connection-id');
      if (!connectionId) {
        throw cloudError(
          'CLOUD_ACP_CONNECTION_MISSING',
          'ACP SSE 响应缺少 Acp-Connection-Id，拒绝在未知连接上发送消息',
        );
      }
      const queue: Record<string, unknown>[] = [];
      let ended = false;
      void (async () => {
        try {
          for await (const event of stream.events) {
            try {
              const frame: unknown = JSON.parse(event.data);
              if (isRecord(frame)) queue.push(frame);
            } catch {
              // 忽略心跳/非 JSON 帧。
            }
          }
        } catch {
          // waitFor 会在没有收到对应响应时报告流中断。
        } finally {
          ended = true;
        }
      })();

      const send = async (id: number, method: string, params: Record<string, unknown>): Promise<void> => {
        const response = await this.transport.request('POST', link, {
          headers: {
            Authorization: `Bearer ${ticket}`,
            'Content-Type': 'application/json',
            'Acp-Connection-Id': connectionId,
          },
          body: { jsonrpc: '2.0', id, method, params },
        });
        if (response.status === 401) {
          throw cloudError(
            'CLOUD_ACP_TICKET_MISSING',
            'ACP 票据失效，请按 task_id 查询云端任务换取新 token 后重试',
            { taskId },
            response.status,
          );
        }
        if (response.status >= 400) throw errorFromResponse(response.status, response.body, '/acp');
      };

      const waitFor = async (id: number) => {
        // 这里用真实墙钟做超时；注入时钟只用于 token 生命周期测试。
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          const index = queue.findIndex((frame) => frame['id'] === id && frame['method'] === undefined);
          const reply = queue[index];
          if (reply) {
            const updates = queue.splice(0, index + 1);
            updates.pop(); // 丢弃响应帧，保留响应之后可能已到达的帧。
            const rpcError = mapAcpRpcError(reply);
            if (rpcError) {
              throw cloudError(
                (rpcError.code === 'AUTH_REQUIRED' ? 'CLOUD_ACP_TICKET_MISSING' : rpcError.code) as WorkBuddyGatewayErrorCode,
                rpcError.message,
                { taskId },
              );
            }
            return { reply, updates };
          }
          if (ended) {
            throw cloudError(
              'CLOUD_STREAM_INTERRUPTED',
              'ACP SSE 流在收到本次 JSON-RPC 响应前中断，未确认本轮结果',
              { taskId },
            );
          }
          await this.sleep(5);
          // 让出事件循环：注入的 sleep 可能是立即 resolved 的测试桩，不能饿死 SSE socket。
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        throw cloudError('CLOUD_STREAM_INTERRUPTED', '等待 ACP 响应超时，未确认本轮结果', { taskId });
      };

      await send(1, 'initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      });
      await waitFor(1);
      await send(2, 'session/load', { sessionId: taskId, cwd: '/workspace', mcpServers: [] });
      // ACP v1 在 session/load 响应之前回放历史；从这里开始接收新轮的更新。
      await waitFor(2);
      await send(3, 'session/prompt', {
        sessionId: taskId,
        prompt: [{ type: 'text', text: prompt }],
      });
      const { reply, updates } = await waitFor(3);
      const result = isRecord(reply['result']) ? reply['result'] : {};
      const outputs: string[] = [];
      for (const frame of updates) {
        if (frame['method'] !== 'session/update' || !isRecord(frame['params'])) continue;
        const params = frame['params'];
        const update = params['update'];
        if (params['sessionId'] !== taskId || !isRecord(update) || update['sessionUpdate'] !== 'agent_message_chunk') {
          continue;
        }
        const content = update['content'];
        if (isRecord(content) && content['type'] === 'text' && typeof content['text'] === 'string') {
          outputs.push(content['text']);
        }
      }
      const stopReason = typeof result['stopReason'] === 'string' ? result['stopReason'] : '';
      if (!stopReason) {
        throw cloudError('CLOUD_STREAM_INTERRUPTED', 'ACP session/prompt 缺少 stopReason，拒绝标为成功', {
          taskId,
        });
      }
      const output = outputs.join('');
      const normalized = stopReason.trim().toLowerCase();
      const details = { taskId, stopReason, output };
      // 只有 end_turn 是正常结束；其余原因必须如实暴露，不能让下游显示为成功。
      if (normalized === 'end_turn') {
        return { taskId, status: 'succeeded', stopReason, output };
      }
      if (normalized === 'canceled' || normalized === 'cancelled') {
        return { taskId, status: 'canceled', stopReason, output };
      }
      if (normalized === 'refusal') {
        throw cloudError('CLOUD_ACP_REFUSED', 'ACP 会话拒绝本次请求，未正常完成', details);
      }
      if (normalized === 'max_tokens' || normalized === 'max_turn_requests') {
        throw cloudError('CLOUD_ACP_LIMIT_REACHED', 'ACP 会话达到输出或轮次上限，未正常完成', details);
      }
      throw cloudError('CLOUD_ACP_STOP_REASON_UNKNOWN', `ACP 返回未识别的 stopReason：${stopReason}`, details);
    } finally {
      abort.abort();
    }
  }

  /** PC 助理：只提供官方语义，不把扫码登录当作应用授权，也不承诺指定历史会话。 */
  async getLocalAssistant(accountRef: string): Promise<{ online: boolean; note: string }> {
    const body = await this.apiRequest(
      accountRef,
      'GET',
      WORKBUDDY_CLOUD_ENDPOINTS.localAssistant,
      [WORKBUDDY_CLOUD_SCOPES.localAssistantRead],
    );
    const data = isRecord(body) && isRecord(body['data']) ? body['data'] : {};
    return {
      online: data['online'] === true,
      note: 'PC 助理接口不能指定历史会话 ID；需确定会话时请使用云端任务与 task_id。',
    };
  }

  async sendLocalAssistantMessage(
    accountRef: string,
    input: { content: string; msgType?: 'text' | 'permission_response' },
  ): Promise<{ messageId: string | null; note: string }> {
    if (!input.content) throw cloudError('BAD_REQUEST', 'PC 助理消息内容不能为空');
    const body = await this.apiRequest(
      accountRef,
      'POST',
      WORKBUDDY_CLOUD_ENDPOINTS.localAssistantMessage,
      [WORKBUDDY_CLOUD_SCOPES.localAssistantInvoke],
      { content: input.content, msg_type: input.msgType ?? 'text' },
    );
    const data = isRecord(body) && isRecord(body['data']) ? body['data'] : {};
    return {
      messageId: typeof data['message_id'] === 'string' ? data['message_id'] : null,
      note: '消息投递到当前在线 PC 助理；官方未提供指定历史会话 ID 的参数。',
    };
  }

  /** 官方 Open API 页面未给出 revoke 端点；这里只做本地凭据撤销并标注边界。 */
  revoke(accountRef: string, connectionId?: string): {
    localRevoked: true;
    upstreamRevocation: 'not-documented';
    message: string;
  } {
    const key = accountRef.trim();
    const record = this.credentials.read(key);
    const target = connectionId?.trim() || record?.connectionId;
    const ids = new Set<string>();
    if (target) ids.add(target);
    for (const row of this.connections?.list?.() ?? []) {
      if (row.accountRef === key) ids.add(row.id);
    }
    this.credentials.delete(key);
    for (const id of ids) {
      this.connections?.setGatewayState(id, 'canceled');
    }
    return {
      localRevoked: true,
      upstreamRevocation: 'not-documented',
      message: '已删除本地凭据并把连接标记为 canceled；官方 Open API 未提供 revoke 端点，不宣称远端 token 已失效。',
    };
  }

  capabilities(): typeof WORKBUDDY_CLOUD_MODES {
    return WORKBUDDY_CLOUD_MODES;
  }

  /** 供配置自检使用；不输出任何密钥或 token。 */
  diagnostic(): { enabled: boolean; baseUrl: string; scopes: string[]; docs: string } {
    return {
      enabled: this.config.enabled,
      baseUrl: this.config.baseUrl,
      scopes: [...this.config.scopes],
      docs: 'https://open.workbuddy.cn/docs/openapi',
    };
  }
}

/** 供调用方在构造错误详情前统一脱敏，避免把票据写进日志。 */
export { redactCloudText, randomUUID };
