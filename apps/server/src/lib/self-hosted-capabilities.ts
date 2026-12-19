/**
 * TAN-11053 返修：能力后端回读。
 *
 * 协议文档里的 capabilities 只能算 documented；本模块从自托管端点的原生只读接口
 * 回读具体模型的真实能力（Ollama /api/show、LM Studio /api/v1/models）。
 * 回读失败一律返回 null，调用方继续展示 documented 说明，绝不把猜测标成已探测。
 */

import { joinUpstreamUrl } from './upstream-url.ts';
import { isNoKeyCredential } from './self-hosted.ts';

export interface BackendCapabilities {
  verified: 'backend';
  protocol: 'ollama' | 'lmstudio';
  model: string;
  stream: boolean | null;
  tools: boolean | null;
  vision: boolean | null;
  json: boolean | null;
  reasoning: boolean | null;
  /** 原始能力字段（脱敏后的少量元数据），便于审计回读依据。 */
  raw: Record<string, unknown>;
}

export interface CapabilityProbeInput {
  protocol: string;
  /** OpenAI 兼容根路径，通常带 /v1；原生 API 在其上一级。 */
  baseUrl: string;
  apiKey: string;
  models: string[];
  fetchImpl?: typeof fetch;
}

/** 去掉 OpenAI 兼容的 /v1 尾缀，得到厂商原生 API 根路径。 */
export function nativeRoot(baseUrl: string): string {
  const root = baseUrl.trim().replace(/\/+$/, '');
  return root.replace(/\/v1$/i, '');
}

function headers(apiKey: string): Record<string, string> {
  return {
    accept: 'application/json',
    'content-type': 'application/json',
    ...(apiKey.trim() && !isNoKeyCredential(apiKey.trim())
      ? { authorization: `Bearer ${apiKey.trim()}` }
      : {}),
  };
}

async function getJson(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<Record<string, unknown> | null> {
  try {
    const response = await fetchImpl(url, init);
    if (!response.ok) return null;
    const parsed: unknown = await response.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Ollama：POST /api/show { model } → capabilities: string[]。 */
async function ollamaCapabilities(
  input: CapabilityProbeInput,
  fetchImpl: typeof fetch,
  model: string,
): Promise<BackendCapabilities | null> {
  const body = await getJson(fetchImpl, joinUpstreamUrl(nativeRoot(input.baseUrl), 'api/show'), {
    method: 'POST',
    headers: headers(input.apiKey),
    body: JSON.stringify({ model }),
  });
  if (!body) return null;
  const rawCapabilities = body['capabilities'];
  const list = Array.isArray(rawCapabilities)
    ? rawCapabilities.filter((item): item is string => typeof item === 'string')
    : [];
  const has = (name: string): boolean | null => (list.length ? list.includes(name) : null);
  return {
    verified: 'backend',
    protocol: 'ollama',
    model,
    stream: true,
    tools: has('tools'),
    vision: has('vision'),
    json: has('json'),
    reasoning: has('thinking') || has('reasoning'),
    raw: { capabilities: list },
  };
}

/** LM Studio：GET /api/v1/models → data[].capabilities.{vision,reasoning}。 */
async function lmStudioCapabilities(
  input: CapabilityProbeInput,
  fetchImpl: typeof fetch,
  model: string,
): Promise<BackendCapabilities | null> {
  const body = await getJson(fetchImpl, joinUpstreamUrl(nativeRoot(input.baseUrl), 'api/v1/models'), {
    method: 'GET',
    headers: headers(input.apiKey),
  });
  if (!body || !Array.isArray(body['data'])) return null;
  const rows = body.data as Array<Record<string, unknown>>;
  const row =
    rows.find((item) => item['id'] === model || item['key'] === model || item['model_key'] === model) ??
    rows[0];
  if (!row) return null;
  const caps = row['capabilities'];
  const obj = caps && typeof caps === 'object' && !Array.isArray(caps)
    ? (caps as Record<string, unknown>)
    : {};
  const flag = (name: string): boolean | null =>
    typeof obj[name] === 'boolean' ? (obj[name] as boolean) : null;
  return {
    verified: 'backend',
    protocol: 'lmstudio',
    model: typeof row['key'] === 'string' ? row['key'] : model,
    stream: true,
    tools: null,
    vision: flag('vision'),
    json: null,
    reasoning: flag('reasoning'),
    raw: { capabilities: obj },
  };
}

/** 发现接口调用：非自托管协议 / 无可回读模型时返回 null，不抛出。 */
export async function probeBackendCapabilities(
  input: CapabilityProbeInput,
): Promise<BackendCapabilities | null> {
  if (input.protocol !== 'ollama' && input.protocol !== 'lmstudio') return null;
  const model = input.models.find((item) => item.trim())?.trim();
  if (!model) return null;
  const fetchImpl = input.fetchImpl ?? fetch;
  return input.protocol === 'ollama'
    ? ollamaCapabilities(input, fetchImpl, model)
    : lmStudioCapabilities(input, fetchImpl, model);
}
