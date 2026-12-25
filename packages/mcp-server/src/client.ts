import { randomUUID } from 'node:crypto';
/** Daex REST 客户端：统一 token、幂等键、结构化错误。 */

export interface DaexClientOptions {
  baseUrl?: string;
  token?: string;
  fetchImpl?: typeof fetch;
  /** 幂等键生成器（测试可注入）。 */
  idempotencyKey?: () => string;
  /** 调用上下文：同一 tool call（JSON-RPC id）/run 的重试复用同一个幂等键。 */
  context?: { runId?: string | null; callId?: string | number | null };
}

export class DaexApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'DaexApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined>;
  /** 写操作传 true 时带 Idempotency-Key。 */
  idempotent?: boolean;
  /** 显式幂等键（优先于 idempotent 自动生成）。 */
  idempotencyKey?: string;
  /** 附加请求头（如 x-daex-team-id）；token 仍由 client 统一注入。 */
  headers?: Record<string, string>;
}

/**
 * 当前 MCP 进程的会话 id。
 *
 * 优先级：DAEX_MCP_SESSION（host 显式传）> DAEX_RUN_ID（跑在某个 run 里）>
 * `mcp-<pid>-<随机>`。每个 stdio 进程独立一份，模块加载时算一次，
 * 保证 session_allow 只在本次会话生效（TAN-10035 返工）。
 */
export const PROCESS_SESSION_ID =
  process.env['DAEX_MCP_SESSION']?.trim() ||
  process.env['DAEX_RUN_ID']?.trim() ||
  `mcp-${process.pid}-${randomUUID().slice(0, 8)}`;

export class DaexClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly keyFactory: () => string;
  private readonly options: DaexClientOptions;

  constructor(options: DaexClientOptions = {}) {
    this.options = options;
    this.baseUrl = (
      options.baseUrl ??
      process.env['DAEX_API_URL'] ??
      'http://127.0.0.1:5181'
    ).replace(/\/$/, '');
    this.token = options.token ?? process.env['DAEX_TOKEN'] ?? process.env['AUTH_TOKEN'] ?? '';
    this.fetchImpl = options.fetchImpl ?? fetch;
    // 有调用上下文时用「run:call」稳定键：同一 JSON-RPC 请求重试 → 同一个 key，服务端回放。
    // 没有上下文（例如 CLI 单发）时才退回随机 UUID。
    this.keyFactory =
      options.idempotencyKey ??
      (options.context
        ? () =>
            `${options.context?.runId ?? 'norun'}:${String(options.context?.callId ?? 'nocall')}:${this.baseUrl}`
        : () => crypto.randomUUID());
  }

  /** 为一次 MCP tool call 生成作用域客户端：幂等键按 run + JSON-RPC id 稳定。 */
  forCall(context: { runId?: string | null; callId?: string | number | null }): DaexClient {
    return new DaexClient({ ...this.options, context });
  }

  /** MCP 工具调用审计；失败不阻断工具本身，但返回状态并写日志（可观测）。 */
  async audit(input: {
    tool: string;
    runId?: string;
    decision: string;
    detail?: unknown;
  }): Promise<{ ok: boolean; status?: number; error?: string }> {
    try {
      await this.request('/api/audit', {
        method: 'POST',
        body: {
          tool: input.tool,
          decision: input.decision,
          ...(input.runId ? { runId: input.runId } : {}),
          ...(input.detail === undefined ? {} : { detail: input.detail }),
          actor: process.env['DAEX_AGENT_ID'] ?? 'mcp',
        },
      });
      return { ok: true };
    } catch (error) {
      // 审计失败不影响工具结果，但不能静默：记录状态与原因，调用方/日志可查。
      const status = error instanceof DaexApiError ? error.status : undefined;
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        `[daex-mcp] audit failed tool=${input.tool} status=${status ?? 'n/a'}: ${message}`,
      );
      return { ok: false, ...(status === undefined ? {} : { status }), error: message };
    }
  }

  /** 工具策略评估（TAN-9855）：写/危险工具在真正执行前调用服务端策略。 */
  async evaluatePolicy(input: {
    tool: string;
    args: Record<string, unknown>;
    callId?: string | number | null;
    /** 批准后重放：带上次 confirm 返回的 id。 */
    confirmationId?: string | null;
  }): Promise<{ decision: 'allow' | 'confirm'; confirmationId: string | null; reason: string | null }> {
    const body = await this.request<{
      decision?: 'allow' | 'confirm';
      confirmationId?: string | null;
      reason?: string | null;
    }>('/api/mcp-policy/evaluate', {
      method: 'POST',
      body: {
        tool: input.tool,
        args: input.args,
        sessionId: PROCESS_SESSION_ID,
        runId: process.env['DAEX_RUN_ID'] ?? null,
        ...(input.confirmationId ? { confirmationId: input.confirmationId } : {}),
      },
    });
    return {
      decision: body.decision === 'confirm' ? 'confirm' : 'allow',
      confirmationId: body.confirmationId ?? null,
      reason: body.reason ?? null,
    };
  }

  async request<T = unknown>(path: string, options: RequestOptions = {}): Promise<T> {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }

    const headers: Record<string, string> = { accept: 'application/json', ...(options.headers ?? {}) };
    if (this.token) headers['x-daex-token'] = this.token;
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    if (options.idempotencyKey) headers['idempotency-key'] = options.idempotencyKey;
    else if (options.idempotent) headers['idempotency-key'] = this.keyFactory();

    const response = await this.fetchImpl(url.toString(), {
      method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
      headers,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });

    const text = await response.text();
    let payload: unknown;
    try {
      payload = text ? JSON.parse(text) : undefined;
    } catch {
      payload = text;
    }

    if (!response.ok) {
      const error = (payload as { error?: { code?: string; message?: string; details?: unknown } })
        ?.error;
      throw new DaexApiError(
        response.status,
        error?.code ?? `HTTP_${response.status}`,
        error?.message ?? `Daex API 返回 HTTP ${response.status}`,
        error?.details,
      );
    }
    return payload as T;
  }

  /** GET 二进制资产（如 Studio 截图 PNG）；沿用同一 baseUrl / token，不把二进制当 JSON 解析。 */
  async requestBinary(
    path: string,
    options: Pick<RequestOptions, 'headers'> = {},
  ): Promise<{ data: Uint8Array; mimeType: string | null }> {
    const url = new URL(`${this.baseUrl}${path}`);
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (this.token) headers['x-daex-token'] = this.token;
    const response = await this.fetchImpl(url.toString(), { method: 'GET', headers });
    if (!response.ok) {
      const text = await response.text();
      let payload: unknown;
      try {
        payload = text ? JSON.parse(text) : undefined;
      } catch {
        payload = text;
      }
      const error = (payload as { error?: { code?: string; message?: string; details?: unknown } })
        ?.error;
      throw new DaexApiError(
        response.status,
        error?.code ?? `HTTP_${response.status}`,
        error?.message ?? `Daex API 返回 HTTP ${response.status}`,
        error?.details,
      );
    }
    return {
      data: new Uint8Array(await response.arrayBuffer()),
      mimeType: response.headers.get('content-type')?.split(';')[0]?.trim() ?? null,
    };
  }
}
