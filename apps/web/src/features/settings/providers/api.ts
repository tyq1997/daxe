import type { KeyStatus, ProbeResult, ProviderListResponse, ProviderView } from './types.ts';

/**
 * 设置页唯一的网络出口：全部走**同源** `/api/*`。
 *
 * 不在浏览器直连厂商（会 CORS 失败，也会把 Key 暴露给页面上下文）；
 * 测试连接由服务端 `/api/providers/:id/test` 代理。
 * 不依赖 `lib/api.ts`（TAN-9825 正在改），避免冲突。
 */
export interface ApiDeps {
  fetchImpl?: typeof fetch;
  /** 服务端基础地址；默认同源（空串）。 */
  baseUrl?: string;
  /**
   * 本地访问令牌（`x-daex-token`）。
   * 默认从 localStorage `daex.token` 读；与 TAN-9825 的 api client 使用同一个 key，
   * 待其合入后可直接换成 `defaultToken`。生产 AUTH_TOKEN 非空时，所有写请求都必须带它。
   */
  token?: string | (() => string | null);
}

/** 与 TAN-9825 约定的 token 存储键。 */
export const TOKEN_STORAGE_KEY = 'daex.token';

export function readStoredToken(storage?: Pick<Storage, 'getItem'>): string | null {
  try {
    const store = storage ?? (typeof localStorage === 'undefined' ? undefined : localStorage);
    const value = store?.getItem(TOKEN_STORAGE_KEY)?.trim();
    return value ? value : null;
  } catch {
    return null;
  }
}

export function saveStoredToken(token: string, storage?: Pick<Storage, 'setItem'>): void {
  try {
    const store = storage ?? (typeof localStorage === 'undefined' ? undefined : localStorage);
    const value = token.trim();
    if (!store) return;
    if (value) store.setItem(TOKEN_STORAGE_KEY, value);
  } catch {
    /* 隐私模式下 localStorage 不可写，忽略 */
  }
}

function resolveToken(deps: ApiDeps): string | null {
  if (typeof deps.token === 'function') return deps.token();
  if (typeof deps.token === 'string') return deps.token.trim() || null;
  return readStoredToken();
}

function url(deps: ApiDeps, path: string): string {
  return `${(deps.baseUrl ?? '').replace(/\/+$/, '')}${path}`;
}

async function json<T>(response: Response): Promise<T> {
  if (!response.ok) {
    let message = `HTTP ${response.status}`;
    try {
      const body = (await response.json()) as { error?: { message?: string; code?: string } };
      if (body.error?.message) message = body.error.message;
      const code = body.error?.code ?? 'HTTP_ERROR';
      const error = new Error(message) as Error & { code?: string; status?: number };
      error.code = code;
      error.status = response.status;
      throw error;
    } catch (parseError) {
      if (parseError instanceof Error && (parseError as { status?: number }).status) throw parseError;
      const error = new Error(message) as Error & { status?: number };
      error.status = response.status;
      throw error;
    }
  }
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  if (text.trim().length === 0) return undefined as T;
  return JSON.parse(text) as T;
}

/** 每个请求都带上访问令牌；GET 在 dev 下可匿名，但带上是无害且必要的（生产写请求必需）。 */
function authHeaders(deps: ApiDeps, extra: Record<string, string> = {}): Record<string, string> {
  const token = resolveToken(deps);
  return { accept: 'application/json', ...(token ? { 'x-daex-token': token } : {}), ...extra };
}

export function createProvidersApi(deps: ApiDeps = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;

  return {
    async list(): Promise<ProviderView[]> {
      const response = await fetchImpl(url(deps, '/api/providers'), {
        headers: authHeaders(deps),
      });
      const body = await json<ProviderListResponse>(response);
      return body.items;
    },

    /** 新建或轮换：同一个 provider 用固定 label，服务端以 (provider,label) 去重后 rotate。 */
    async saveKey(input: {
      provider: string;
      key: string;
      label: string;
      existingKeyId?: string;
    }): Promise<void> {
      if (input.existingKeyId) {
        await json(
          await fetchImpl(url(deps, `/api/keys/${input.existingKeyId}`), {
            method: 'PATCH',
            headers: authHeaders(deps, { 'content-type': 'application/json' }),
            body: JSON.stringify({ secret: input.key }),
          }),
        );
        return;
      }
      await json(
        await fetchImpl(url(deps, '/api/keys'), {
          method: 'POST',
          headers: authHeaders(deps, { 'content-type': 'application/json' }),
          body: JSON.stringify({ provider: input.provider, label: input.label, secret: input.key }),
        }),
      );
    },

    async updateSettings(
      provider: string,
      patch: { model?: string; baseUrl?: string; note?: string; isDefault?: boolean },
    ): Promise<void> {
      await json(
        await fetchImpl(url(deps, `/api/providers/${encodeURIComponent(provider)}`), {
          method: 'PATCH',
          headers: authHeaders(deps, { 'content-type': 'application/json' }),
          body: JSON.stringify(patch),
        }),
      );
    },

    async test(
      provider: string,
      options: { key?: string; keyId?: string; baseUrl?: string; model?: string } = {},
    ): Promise<ProbeResult> {
      const response = await fetchImpl(url(deps, `/api/providers/${encodeURIComponent(provider)}/test`), {
        method: 'POST',
        headers: authHeaders(deps, { 'content-type': 'application/json' }),
        body: JSON.stringify(options),
      });
      return json<ProbeResult>(response);
    },

    async remove(provider: string): Promise<void> {
      await json(
        await fetchImpl(url(deps, `/api/providers/${encodeURIComponent(provider)}`), {
          method: 'DELETE',
        }),
      );
    },
  };
}

export type ProvidersApi = ReturnType<typeof createProvidersApi>;

/** 前端只做轻校验，最终以服务端与厂商返回为准。 */
export function validateKey(key: string): { ok: boolean; message?: string } {
  const value = key.trim();
  if (value.length === 0) return { ok: false, message: '请填写 API Key' };
  if (value.length < 8) return { ok: false, message: 'Key 太短（至少 8 个字符）' };
  if (/\s/.test(value)) return { ok: false, message: 'Key 不能包含空格或换行' };
  if (/^[<{].*[>}]$/.test(value) || /^(your[-_]?key|xxx+|\*+)$/i.test(value)) {
    return { ok: false, message: '这是占位符，不是真实 Key' };
  }
  return { ok: true };
}

export function statusLabel(status: KeyStatus): string {
  if (status === 'ok') return '可用';
  if (status === 'error') return '失败';
  return '未测试';
}

/** 只在拿到服务端掩码时展示；服务端未配置则显示「未配置」。 */
export function displayMask(provider: ProviderView): string {
  return provider.key?.masked ?? '未配置';
}
