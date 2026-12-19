/**
 * TAN-11053：自托管端点档案（OpenAI 兼容 / Ollama / LM Studio）。
 *
 * 这里只放协议事实与错误提示文案，不发起请求：
 * - vault 不接受空 secret，没有 Key 的本地端点统一写入固定占位值；
 * - 网关 translator 识别该占位值后不发 Authorization 头；
 * - 能力描述来自官方协议文档，属于「已记录」而非对具体模型做过真实探测。
 */

/** vault 中代表「该端点不需要鉴权」的占位凭据；不是真实 Key，禁止作为密钥使用。 */
export const NO_KEY_CREDENTIAL = 'daex-no-key-required';

export const NO_KEY_PROTOCOLS = ['openai-compatible', 'ollama', 'lmstudio'] as const;
export const SELF_HOSTED_PROTOCOLS = ['ollama', 'lmstudio'] as const;
export type SelfHostedProtocol = (typeof SELF_HOSTED_PROTOCOLS)[number];

export interface CapabilityNotes {
  /** 流式输出支持情况 */
  stream: string;
  /** 工具调用支持情况 */
  tools: string;
  /** 视觉/图片输入支持情况 */
  vision: string;
  /** JSON 模式/结构化输出支持情况 */
  json: string;
  /** 推理/思考输出支持情况 */
  reasoning: string;
}

export interface SelfHostedProfile {
  id: SelfHostedProtocol;
  label: string;
  /** 仅作为 UI/文档默认值，不会自动替换用户填写的 base URL。 */
  defaultBaseUrl: string;
  /** 相对 base URL 的模型列表路径（OpenAI 兼容 /models）。 */
  modelListPath: string;
  modelNaming: string;
  capabilities: CapabilityNotes;
  docsUrl: string;
  hints: {
    unreachable: string;
    notFound: string;
    auth: string;
  };
}

export const SELF_HOSTED_PROFILES: Record<SelfHostedProtocol, SelfHostedProfile> = {
  ollama: {
    id: 'ollama',
    label: 'Ollama（本机 OpenAI 兼容）',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    modelListPath: 'models',
    modelNaming:
      '使用 Ollama 标签名，例如 qwen2.5:7b、llama3.2、gemma4:cloud；/v1/models 返回的 id 即标签名',
    capabilities: {
      stream: '支持 SSE 流式（/v1/chat/completions、/v1/completions）',
      tools: '取决于模型（如 qwen3 支持 function calling），可用 /api/show 核对',
      vision: '取决于模型，仅视觉模型支持图片输入',
      json: '支持 JSON mode / JSON schema（模型相关）',
      reasoning: '思考模型支持 think / reasoning effort；/v1/responses 自 v0.13.3 起提供',
    },
    docsUrl: 'https://docs.ollama.com/api/openai-compatibility',
    hints: {
      unreachable: '确认 Ollama 已在本机运行并监听 11434，base URL 通常为 http://127.0.0.1:11434/v1',
      notFound: '模型名需与 ollama list 的标签一致（如 qwen2.5:7b），未拉取的模型先执行 ollama pull',
      auth: '本机 Ollama 默认不需要 Key；只有云端 API 才使用 Bearer Key',
    },
  },
  lmstudio: {
    id: 'lmstudio',
    label: 'LM Studio（本机 OpenAI 兼容）',
    defaultBaseUrl: 'http://127.0.0.1:1234/v1',
    modelListPath: 'models',
    modelNaming:
      '使用 LM Studio 模型标识符，例如 openai/gpt-oss-20b；/v1/models 返回已加载模型的 id，原生 /api/v1/models 返回键 key',
    capabilities: {
      stream: '支持 SSE 流式（/v1/chat/completions、/v1/responses）',
      tools: '/v1/chat/completions 支持自定义工具；原生 /api/v1/chat 不支持自定义工具与 MCP',
      vision: '取决于模型，原生 /api/v1/models 的 capabilities.vision 可核对',
      json: '支持 JSON schema 结构化输出',
      reasoning: '原生 /api/v1/models 的 capabilities.reasoning 可核对；/v1/responses 支持 Codex',
    },
    docsUrl: 'https://lmstudio.ai/docs/api/openai-api',
    hints: {
      unreachable: '确认 LM Studio 本地服务器已启动并监听 1234，base URL 通常为 http://127.0.0.1:1234/v1',
      notFound: '先确认模型已加载；模型名用 /v1/models 返回的 id（如 openai/gpt-oss-20b）',
      auth: '本机 LM Studio 默认不需要 Key；示例中的 lm-studio 只是占位值，服务端可在设置里启用 API token',
    },
  },
};

export function isSelfHostedProtocol(value: string): value is SelfHostedProtocol {
  return Object.prototype.hasOwnProperty.call(SELF_HOSTED_PROFILES, value);
}

export function isNoKeyProtocol(value: string): boolean {
  return (NO_KEY_PROTOCOLS as readonly string[]).includes(value);
}

/** 将用户留空的凭据换成占位值；非免密协议仍返回空串，由调用方拒绝。 */
export function credentialForProtocol(protocol: string, credential: string | undefined): string {
  if (credential && credential.trim()) return credential;
  return isNoKeyProtocol(protocol) ? NO_KEY_CREDENTIAL : '';
}

export function isNoKeyCredential(value: string): boolean {
  return value === NO_KEY_CREDENTIAL;
}

export interface ConnectionCapabilities extends CapabilityNotes {
  /** 能力来自协议文档，不代表已经对该模型做过真实探测。 */
  verification: 'documented';
}

/** 通用 OpenAI 兼容端点的能力由上游决定，不做厂商侧假设。 */
export function capabilitiesFor(protocol: string): ConnectionCapabilities | null {
  if (!isSelfHostedProtocol(protocol)) return null;
  const profile = SELF_HOSTED_PROFILES[protocol];
  return { ...profile.capabilities, verification: 'documented' };
}

/** 按协议补充可执行的排障提示；仅对自托管协议生效。 */
export function selfHostedHint(protocol: string, code: string | undefined): string | undefined {
  if (!isSelfHostedProtocol(protocol)) return undefined;
  const hints = SELF_HOSTED_PROFILES[protocol].hints;
  if (code === 'network' || code === 'timeout') return hints.unreachable;
  if (code === 'not_found') return hints.notFound;
  if (code === 'unauthorized' || code === 'forbidden') return hints.auth;
  return undefined;
}
