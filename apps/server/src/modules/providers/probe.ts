import type { ProviderDefinition } from '@daex/core';
import { joinUpstreamUrl, validateUpstreamBaseUrl } from '../../lib/upstream-url.ts';
import { isNoKeyCredential } from '../../lib/self-hosted.ts';

/**
 * 服务端连通性探测：由 API 进程发起请求，避免浏览器 CORS 与跨域密钥暴露。
 *
 * - 只请求 `{baseUrl}/models`（OpenAI 兼容的最小只读接口）；
 * - 10s 超时；网络层可注入，便于单测；
 * - 返回结构化错误码，前端按 code 分支展示，不透出完整 key。
 */
export interface ProbeInput {
  provider: ProviderDefinition;
  apiKey: string;
  baseUrl?: string;
  model?: string;
}

export type ProbeErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'rate_limited'
  | 'server_error'
  | 'timeout'
  | 'network'
  | 'bad_request'
  /** TAN-11053 返修：上游返回非 JSON、data 非数组或全为无效项。 */
  | 'bad_response'
  | 'unknown';

export interface ProbeError {
  code: ProbeErrorCode;
  message: string;
  hint: string;
  status?: number;
}

export interface ProbeResult {
  ok: boolean;
  latencyMs: number;
  model?: string;
  error?: ProbeError;
}

/** TAN-11053：上游 `/models` 的完整模型清单，供自托管端点发现使用。 */
export interface UpstreamModelView {
  id: string;
  ownedBy?: string;
  created?: number;
}

export interface ListModelsResult {
  ok: boolean;
  latencyMs: number;
  models: UpstreamModelView[];
  /** 被跳过的异常项数量（无 id / 类型错误 / 重复），不视为请求失败。 */
  skipped?: number;
  error?: ProbeError;
}

export interface ProbeDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

function authHeaders(provider: ProviderDefinition, apiKey: string): Record<string, string> {
  if (provider.authStyle === 'header') {
    return { [provider.authHeader ?? 'x-api-key']: apiKey };
  }
  if (provider.authStyle === 'bearer') {
    // TAN-11053：占位凭据代表「本机无 Key」，不要发一个假的 Bearer 给自托管端点。
    return isNoKeyCredential(apiKey.trim()) ? {} : { authorization: `Bearer ${apiKey.trim()}` };
  }
  return {};
}

export function describeStatus(status: number): ProbeError {
  if (status === 401) {
    return {
      code: 'unauthorized',
      message: 'Key 无效或已过期（401），请检查是否复制完整',
      hint: '到厂商控制台重新生成 Key，注意不要带空格或引号',
      status,
    };
  }
  if (status === 403) {
    return {
      code: 'forbidden',
      message: 'Key 没有访问权限（403），可能未开通该模型',
      hint: '在厂商控制台为该 Key 开通对应模型或调整权限',
      status,
    };
  }
  if (status === 404) {
    return {
      code: 'not_found',
      message: '接口或模型不存在（404）',
      hint: '检查 baseUrl 是否带 /v1，模型名是否正确',
      status,
    };
  }
  if (status === 429) {
    return {
      code: 'rate_limited',
      message: '触发限流或配额不足（429）',
      hint: '稍后重试，或在厂商控制台提升配额/充值',
      status,
    };
  }
  if (status >= 500) {
    return { code: 'server_error', message: `厂商服务异常（${status}）`, hint: '这不是你的 Key 问题，稍后重试', status };
  }
  return { code: 'bad_request', message: `请求被拒绝（${status}）`, hint: '检查 baseUrl、模型名与请求格式', status };
}

interface ModelsBody {
  data?: unknown;
  model?: string;
}

interface ModelsFetchResult {
  ok: boolean;
  latencyMs: number;
  body?: ModelsBody;
  error?: ProbeError;
}

/** TAN-11053 返修：坏响应统一转成结构化错误，不能落到 500 或伪装成成功。 */
function badResponse(message: string, hint: string): ProbeError {
  return { code: 'bad_response', message, hint };
}

function parseModelsBody(text: string): { body?: ModelsBody; error?: ProbeError } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      error: badResponse(
        '上游 /models 返回的不是合法 JSON',
        '检查 baseUrl 是否指向 OpenAI 兼容服务的 /v1 根路径，而不是网页或代理错误页',
      ),
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      error: badResponse('上游 /models 返回的不是 JSON 对象', '上游需返回 OpenAI 形状的 { data: [...] }'),
    };
  }
  return { body: parsed as ModelsBody };
}

/** 共用 `/models` 请求：连通性探测与模型发现都走同一条地址/鉴权/超时路径。 */
async function fetchModels(input: ProbeInput, deps: ProbeDeps): Promise<ModelsFetchResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => Date.now());
  const timeoutMs = deps.timeoutMs ?? 10_000;
  const candidate = input.baseUrl?.trim() || input.provider.baseUrl;
  const checked = validateUpstreamBaseUrl(candidate);
  if (!checked.ok || !checked.root) {
    return {
      ok: false,
      latencyMs: 0,
      error: {
        code: 'bad_request',
        message: checked.message ?? '缺少 baseUrl',
        hint: '仅支持 http/https；明文 http 限本机回环或可信主机',
      },
    };
  }

  const started = now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(joinUpstreamUrl(checked.root, 'models'), {
      method: 'GET',
      headers: { accept: 'application/json', ...authHeaders(input.provider, input.apiKey.trim()) },
      signal: controller.signal,
    });
    const latencyMs = Math.max(0, now() - started);
    if (!response.ok) return { ok: false, latencyMs, error: describeStatus(response.status) };
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        latencyMs,
        error: badResponse(`无法读取上游 /models 响应：${detail}`, '检查上游是否正常返回响应体'),
      };
    }
    const parsed = parseModelsBody(text);
    if (parsed.error) return { ok: false, latencyMs, error: parsed.error };
    return { ok: true, latencyMs, body: parsed.body };
  } catch (error) {
    const latencyMs = Math.max(0, now() - started);
    const aborted =
      error instanceof Error && (error.name === 'AbortError' || /abort/i.test(error.message));
    if (aborted) {
      return {
        ok: false,
        latencyMs,
        error: {
          code: 'timeout',
          message: `连接超时（>${Math.round(timeoutMs / 1000)}s）`,
          hint: '检查服务器出网与该 baseUrl，或稍后重试',
        },
      };
    }
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      latencyMs,
      error: { code: 'network', message: `无法连接：${detail}`, hint: '确认服务器可访问该地址（代理/防火墙）' },
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 从已解析的 data 字段取出首个合法模型 id；非数组/空项一律跳过。 */
function firstModelId(body: ModelsBody | undefined): string | undefined {
  if (!Array.isArray(body?.data)) return undefined;
  for (const item of body.data) {
    if (!item || typeof item !== 'object') continue;
    const id = (item as { id?: unknown }).id;
    if (typeof id === 'string' && id.trim()) return id.trim();
  }
  return undefined;
}

export async function probeProvider(input: ProbeInput, deps: ProbeDeps = {}): Promise<ProbeResult> {
  const result = await fetchModels(input, deps);
  if (!result.ok) return { ok: false, latencyMs: result.latencyMs, error: result.error };
  // 上游 200 但 data 非数组/无有效模型时不能报告成功：那不是一次有效连通性结论。
  const model = firstModelId(result.body) ?? result.body?.model ?? input.model;
  if (!model) {
    return {
      ok: false,
      latencyMs: result.latencyMs,
      error: badResponse(
        '上游 /models 未返回任何有效模型',
        '确认已加载/拉取至少一个模型；Ollama 用 ollama list，LM Studio 需先加载模型',
      ),
    };
  }
  // data 非数组时即使外层有 model 字段也是坏响应，不能算连通成功。
  if (!Array.isArray(result.body?.data)) {
    return {
      ok: false,
      latencyMs: result.latencyMs,
      error: badResponse('上游 /models 的 data 字段不是数组', '上游需返回 OpenAI 形状的 { data: [...] }'),
    };
  }
  return { ok: true, latencyMs: result.latencyMs, model };
}

/** TAN-11053：从 `{baseUrl}/models` 发现完整模型列表，失败时给出结构化原因。 */
export async function listUpstreamModels(
  input: ProbeInput,
  deps: ProbeDeps = {},
): Promise<ListModelsResult> {
  const result = await fetchModels(input, deps);
  if (!result.ok) return { ok: false, latencyMs: result.latencyMs, models: [], error: result.error };

  // 非数组是协议错误：返回结构化 bad_response，绝不让 for..of 抛 500。
  if (!Array.isArray(result.body?.data)) {
    return {
      ok: false,
      latencyMs: result.latencyMs,
      models: [],
      error: badResponse('上游 /models 的 data 字段不是数组', '上游需返回 OpenAI 形状的 { data: [...] }'),
    };
  }

  const seen = new Set<string>();
  const models: UpstreamModelView[] = [];
  let skipped = 0;
  for (const item of result.body.data) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      skipped += 1;
      continue;
    }
    const row = item as { id?: unknown; owned_by?: unknown; created?: unknown };
    const id = typeof row.id === 'string' ? row.id.trim() : '';
    if (!id || id.length > 200) {
      skipped += 1;
      continue;
    }
    if (seen.has(id)) {
      skipped += 1;
      continue;
    }
    seen.add(id);
    models.push({
      id,
      ...(typeof row.owned_by === 'string' && row.owned_by ? { ownedBy: row.owned_by } : {}),
      ...(typeof row.created === 'number' ? { created: row.created } : {}),
    });
  }
  // 有数据但全部是无效项：是坏响应，不能报告 ok:true 的空清单。
  if (result.body.data.length > 0 && models.length === 0) {
    return {
      ok: false,
      latencyMs: result.latencyMs,
      models: [],
      skipped,
      error: badResponse('上游 /models 的 data 全为无效项', '每项必须是含非空字符串 id 的对象'),
    };
  }
  return { ok: true, latencyMs: result.latencyMs, models, ...(skipped ? { skipped } : {}) };
}