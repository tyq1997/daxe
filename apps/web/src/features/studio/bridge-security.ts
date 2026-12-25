/**
 * Studio 壳内直嵌预览跨源安全防线与 Bridge 通信校验器。
 *
 * 安全铁律：
 * 1. 预览 `<iframe>` 必须指向跨源独立端口（Studio Preview Proxy，如 `http://127.0.0.1:<proxyPort>`），
 *    严禁与当前 Daxe 主壳同源（`previewOrigin !== hostOrigin`），从物理源头杜绝预览页接触
 *    `localStorage['daex.token']` 或 `window.daexDesktop`；
 * 2. 固定沙箱属性 `allow-scripts allow-same-origin allow-forms allow-modals allow-popups`
 *    （禁止 `allow-top-navigation` 等越权能力）；
 * 3. 所有 `postMessage` 必须同时通过 `source`、`origin`、`channel === 'daxe-studio'`
 *    与恒定时间 `sessionNonce` 四重校验，非法消息一律静默忽略；
 * 4. 父窗口向预览发送指令时，targetOrigin 必须严格锁定为 `expectedOrigin`，严禁使用 `'*'`。
 */

import type { StudioDiagnostic } from './contracts.ts';

export const STUDIO_BRIDGE_CHANNEL = 'daxe-studio' as const;
export const STUDIO_BRIDGE_PROTOCOL_VERSION = 1 as const;

/** 验收要求固定的跨源沙箱属性（严禁追加 allow-top-navigation 等高危权限）。 */
export const STUDIO_PREVIEW_SANDBOX =
  'allow-scripts allow-same-origin allow-forms allow-modals allow-popups' as const;

export const STUDIO_PREVIEW_SANDBOX_TOKENS = [
  'allow-scripts',
  'allow-same-origin',
  'allow-forms',
  'allow-modals',
  'allow-popups',
] as const;

export type PreviewUrlValidationErrorCode =
  | 'EMPTY_URL'
  | 'INVALID_URL'
  | 'UNSAFE_PROTOCOL'
  | 'SAME_ORIGIN_FORBIDDEN';

export type PreviewUrlValidationResult =
  | {
      ok: true;
      url: string;
      origin: string;
      port: string;
      pathname: string;
    }
  | {
      ok: false;
      code: PreviewUrlValidationErrorCode;
      reason: string;
    };

/**
 * 校验即将载入壳内 `<iframe>` 的预览代理 URL：
 * - 仅允许 `http:` 或 `https:`；
 * - 必须与宿主窗口 `hostOrigin` 跨源（不同端口或不同主机），严禁同源直嵌。
 */
export function validatePreviewIframeTarget(
  rawUrl: string | null | undefined,
  hostOrigin: string,
): PreviewUrlValidationResult {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) {
    return {
      ok: false,
      code: 'EMPTY_URL',
      reason: '预览代理地址为空，等待 Studio Preview Proxy 分配独立端口。',
    };
  }

  // 先识别显式协议（拦截 javascript: / data: / file: 等非 http(s) 协议）
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  if (!schemeMatch) {
    return {
      ok: false,
      code: 'INVALID_URL',
      reason: '预览地址必须是包含独立端口的完整跨源 URL，禁止使用同源相对路径。',
    };
  }
  const scheme = schemeMatch[1]!.toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') {
    return {
      ok: false,
      code: 'UNSAFE_PROTOCOL',
      reason: `预览地址仅允许 http/https 协议，已拦截 ${scheme}:`,
    };
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    return {
      ok: false,
      code: 'INVALID_URL',
      reason: `预览地址格式非法：${trimmed}`,
    };
  }

  let parsedTarget: URL;
  try {
    parsedTarget = new URL(trimmed);
  } catch {
    return {
      ok: false,
      code: 'INVALID_URL',
      reason: `预览地址格式非法：${trimmed}`,
    };
  }

  if (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') {
    return {
      ok: false,
      code: 'UNSAFE_PROTOCOL',
      reason: `预览地址仅允许 http/https 协议，已拦截 ${parsedTarget.protocol}`,
    };
  }

  let normalizedHostOrigin = hostOrigin.trim();
  try {
    if (normalizedHostOrigin && normalizedHostOrigin !== 'null') {
      normalizedHostOrigin = new URL(normalizedHostOrigin).origin;
    }
  } catch {
    /* keep raw string comparison */
  }

  if (normalizedHostOrigin && parsedTarget.origin.toLowerCase() === normalizedHostOrigin.toLowerCase()) {
    return {
      ok: false,
      code: 'SAME_ORIGIN_FORBIDDEN',
      reason: `跨源安全拦截：预览地址 (${parsedTarget.origin}) 与 Daxe 主壳同源，已阻止加载以保护 daex.token 与桌面特权 API。`,
    };
  }

  return {
    ok: true,
    url: parsedTarget.toString(),
    origin: parsedTarget.origin,
    port: parsedTarget.port || (parsedTarget.protocol === 'https:' ? '443' : '80'),
    pathname: `${parsedTarget.pathname}${parsedTarget.search}${parsedTarget.hash}` || '/',
  };
}

/** 恒定时间字符串比对，防止通过侧信道猜解 `sessionNonce`。 */
export function constantTimeEqualNonce(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export type StudioPreviewToHostMessage =
  | {
      channel: typeof STUDIO_BRIDGE_CHANNEL;
      version: number;
      nonce: string;
      type: 'bridge:ready';
      payload: {
        url: string;
        route: string;
        title?: string;
        viewport?: { width: number; height: number; devicePixelRatio?: number };
        supportsAstLoc?: boolean;
        discoveredRoutes?: readonly string[];
      };
    }
  | {
      channel: typeof STUDIO_BRIDGE_CHANNEL;
      version: number;
      nonce: string;
      type: 'bridge:pong';
      payload: { timestamp: number };
    }
  | {
      channel: typeof STUDIO_BRIDGE_CHANNEL;
      version: number;
      nonce: string;
      type: 'nav:changed';
      payload: { url: string; route: string; title?: string };
    }
  | {
      channel: typeof STUDIO_BRIDGE_CHANNEL;
      version: number;
      nonce: string;
      type: 'hmr:update';
      payload: {
        status: 'updating' | 'updated' | 'error' | 'full-reload';
        durationMs?: number;
        modules?: readonly string[];
        errorMessage?: string;
      };
    }
  | {
      channel: typeof STUDIO_BRIDGE_CHANNEL;
      version: number;
      nonce: string;
      type: 'inspector:hover';
      payload: { element: Record<string, unknown> | null };
    }
  | {
      channel: typeof STUDIO_BRIDGE_CHANNEL;
      version: number;
      nonce: string;
      type: 'inspector:select';
      payload: { element: Record<string, unknown>; mode: 'pick' | 'annotate' };
    }
  | {
      channel: typeof STUDIO_BRIDGE_CHANNEL;
      version: number;
      nonce: string;
      type: 'inspector:edit';
      payload: {
        element: Record<string, unknown>;
        changes: {
          dx?: number;
          dy?: number;
          scale?: number;
          originalText?: string;
          newText?: string;
          targetRoute?: string;
        };
      };
    }
  | {
      channel: typeof STUDIO_BRIDGE_CHANNEL;
      version: number;
      nonce: string;
      type: 'runtime:error';
      payload: { diagnostic: Partial<StudioDiagnostic> & { message: string } };
    }
  | {
      channel: typeof STUDIO_BRIDGE_CHANNEL;
      version: number;
      nonce: string;
      type: 'console:error';
      payload: {
        level?: 'error' | 'warn';
        message: string;
        args?: readonly string[];
        stack?: string;
        timestamp?: string;
      };
    }
  | {
      channel: typeof STUDIO_BRIDGE_CHANNEL;
      version: number;
      nonce: string;
      type: 'network:error';
      payload: {
        method: string;
        url: string;
        status?: number;
        statusText?: string;
        message: string;
        durationMs?: number;
        timestamp?: string;
      };
    };

export type StudioHostToPreviewMessageType =
  | 'host:ping'
  | 'inspector:set-mode'
  | 'inspector:highlight'
  | 'inspector:unlock'
  | 'inspector:sync-annotations'
  | 'inspector:sync-routes'
  | 'preview:navigate'
  | 'preview:reload'
  | 'preview:set-theme';

export interface StudioHostToPreviewEnvelope<T extends StudioHostToPreviewMessageType = StudioHostToPreviewMessageType> {
  channel: typeof STUDIO_BRIDGE_CHANNEL;
  version: typeof STUDIO_BRIDGE_PROTOCOL_VERSION;
  nonce: string;
  type: T;
  payload: Record<string, unknown>;
}

export type BridgeVerificationRejection =
  | 'source_mismatch'
  | 'origin_mismatch'
  | 'invalid_channel'
  | 'nonce_mismatch'
  | 'invalid_payload';

export type VerifyBridgeMessageResult =
  | { ok: true; message: StudioPreviewToHostMessage }
  | { ok: false; reason: BridgeVerificationRejection; error: string };

const ALLOWED_PREVIEW_TO_HOST_TYPES = new Set<StudioPreviewToHostMessage['type']>([
  'bridge:ready',
  'bridge:pong',
  'nav:changed',
  'hmr:update',
  'inspector:hover',
  'inspector:select',
  'inspector:edit',
  'runtime:error',
  'console:error',
  'network:error',
]);

export interface VerifyPreviewMessageOptions {
  expectedNonce: string | null | undefined;
  expectedOrigin: string | null | undefined;
  /** 当传入 `iframe.contentWindow` 时，同时校验 `event.source === expectedSource`。 */
  expectedSource?: unknown;
}

/**
 * 严格校验来自预览沙箱 `<iframe>` 的 `MessageEvent`：
 * 任一条件不满足即拒绝，确保伪造 `origin` 或错误 `sessionNonce` 的消息被 100% 忽略。
 */
export function verifyStudioPreviewMessage(
  event: { data: unknown; origin: string; source?: unknown },
  options: VerifyPreviewMessageOptions,
): VerifyBridgeMessageResult {
  if (options.expectedSource !== undefined && options.expectedSource !== null) {
    if (event.source !== options.expectedSource) {
      return {
        ok: false,
        reason: 'source_mismatch',
        error: '消息来源窗口与当前预览 iframe 不匹配',
      };
    }
  }

  const expectedOrigin = (options.expectedOrigin ?? '').trim();
  if (!expectedOrigin || event.origin.toLowerCase() !== expectedOrigin.toLowerCase()) {
    return {
      ok: false,
      reason: 'origin_mismatch',
      error: `消息 origin (${event.origin || 'empty'}) 与代理源 (${expectedOrigin || 'unset'}) 不匹配`,
    };
  }

  const raw = event.data;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      reason: 'invalid_channel',
      error: 'Bridge 消息不是对象信封',
    };
  }

  const record = raw as Record<string, unknown>;
  if (record['channel'] !== STUDIO_BRIDGE_CHANNEL) {
    return {
      ok: false,
      reason: 'invalid_channel',
      error: `消息信道不匹配，期望 "${STUDIO_BRIDGE_CHANNEL}"`,
    };
  }

  const expectedNonce = (options.expectedNonce ?? '').trim();
  const actualNonce = typeof record['nonce'] === 'string' ? record['nonce'] : '';
  if (
    expectedNonce.length < 8 ||
    actualNonce.length < 8 ||
    !constantTimeEqualNonce(actualNonce, expectedNonce)
  ) {
    return {
      ok: false,
      reason: 'nonce_mismatch',
      error: 'Bridge 消息 sessionNonce 校验失败，已忽略该消息',
    };
  }

  const type = record['type'];
  const payload = record['payload'];
  if (
    typeof type !== 'string' ||
    !ALLOWED_PREVIEW_TO_HOST_TYPES.has(type as StudioPreviewToHostMessage['type']) ||
    !payload ||
    typeof payload !== 'object' ||
    Array.isArray(payload)
  ) {
    return {
      ok: false,
      reason: 'invalid_payload',
      error: `未知或格式非法的 Bridge 消息类型：${String(type)}`,
    };
  }

  const p = payload as Record<string, unknown>;
  if (
    (type === 'bridge:ready' || type === 'nav:changed') &&
    (typeof p['route'] !== 'string' || typeof p['url'] !== 'string')
  ) {
    return { ok: false, reason: 'invalid_payload', error: `${type} 缺少有效的 url 或 route` };
  }
  if (
    type === 'hmr:update' &&
    !['updating', 'updated', 'error', 'full-reload'].includes(String(p['status']))
  ) {
    return { ok: false, reason: 'invalid_payload', error: 'hmr:update status 非法' };
  }
  if (type === 'console:error' && typeof p['message'] !== 'string') {
    return { ok: false, reason: 'invalid_payload', error: 'console:error 缺少 message' };
  }
  if (
    type === 'network:error' &&
    (typeof p['method'] !== 'string' || typeof p['url'] !== 'string' || typeof p['message'] !== 'string')
  ) {
    return { ok: false, reason: 'invalid_payload', error: 'network:error 载荷不完整' };
  }
  if (type === 'runtime:error') {
    const diag = p['diagnostic'];
    if (!diag || typeof diag !== 'object' || typeof (diag as Record<string, unknown>)['message'] !== 'string') {
      return { ok: false, reason: 'invalid_payload', error: 'runtime:error 缺少 diagnostic.message' };
    }
  }

  return {
    ok: true,
    message: {
      channel: STUDIO_BRIDGE_CHANNEL,
      version: typeof record['version'] === 'number' ? record['version'] : STUDIO_BRIDGE_PROTOCOL_VERSION,
      nonce: actualNonce,
      type: type as StudioPreviewToHostMessage['type'],
      payload: p as never,
    } as StudioPreviewToHostMessage,
  };
}

/** 构造发往预览沙箱 iframe 的标准信封消息。 */
export function createStudioHostMessage<T extends StudioHostToPreviewMessageType>(
  nonce: string,
  type: T,
  payload: Record<string, unknown>,
): StudioHostToPreviewEnvelope<T> {
  if (!nonce || nonce.trim().length < 8) {
    throw new Error('缺少有效的 sessionNonce，拒绝构造 Bridge 指令');
  }
  return {
    channel: STUDIO_BRIDGE_CHANNEL,
    version: STUDIO_BRIDGE_PROTOCOL_VERSION,
    nonce,
    type,
    payload,
  };
}

/** 安全向预览 iframe 发送指令（严格指定跨源 `expectedOrigin`，拒绝 `'*'`）。 */
export function postMessageToPreviewIframe(
  targetWindow: { postMessage: (message: unknown, targetOrigin: string) => void } | null | undefined,
  expectedOrigin: string | null | undefined,
  nonce: string | null | undefined,
  type: StudioHostToPreviewMessageType,
  payload: Record<string, unknown>,
): boolean {
  const origin = (expectedOrigin ?? '').trim();
  const cleanNonce = (nonce ?? '').trim();
  if (!targetWindow || !origin || origin === '*' || cleanNonce.length < 8) {
    return false;
  }
  const message = createStudioHostMessage(cleanNonce, type, payload);
  targetWindow.postMessage(message, origin);
  return true;
}

/** 将预览 Bridge 上报的运行期/控制台/网络/HMR 错误归一为 `StudioDiagnostic`。 */
export function diagnosticFromBridgeMessage(
  message: StudioPreviewToHostMessage,
  serviceId = 'web',
): StudioDiagnostic | null {
  const now = new Date().toISOString();
  if (message.type === 'runtime:error') {
    const raw = message.payload.diagnostic;
    return {
      id: raw.id || `bridge-runtime-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      source: raw.source ?? 'runtime',
      severity: raw.severity ?? 'error',
      message: raw.message,
      ...(raw.code ? { code: raw.code } : {}),
      ...(raw.file ? { file: raw.file } : {}),
      ...(typeof raw.line === 'number' ? { line: raw.line } : {}),
      ...(typeof raw.column === 'number' ? { column: raw.column } : {}),
      ...(raw.stack ? { stack: raw.stack } : {}),
      ...(raw.url ? { url: raw.url } : {}),
      serviceId: raw.serviceId ?? serviceId,
      timestamp: raw.timestamp ?? now,
      count: raw.count ?? 1,
    };
  }
  if (message.type === 'console:error') {
    return {
      id: `bridge-console-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      source: 'console',
      severity: message.payload.level === 'warn' ? 'warning' : 'error',
      message: message.payload.message,
      ...(message.payload.stack ? { stack: message.payload.stack } : {}),
      serviceId,
      timestamp: message.payload.timestamp ?? now,
      count: 1,
    };
  }
  if (message.type === 'network:error') {
    return {
      id: `bridge-net-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      source: 'network',
      severity: 'error',
      method: message.payload.method,
      url: message.payload.url,
      ...(typeof message.payload.status === 'number' && message.payload.status >= 100
        ? { httpStatus: message.payload.status }
        : {}),
      message: `${message.payload.method} ${message.payload.url} · ${message.payload.message}`,
      serviceId,
      timestamp: message.payload.timestamp ?? now,
      count: 1,
    };
  }
  if (message.type === 'hmr:update' && message.payload.status === 'error') {
    return {
      id: `bridge-hmr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      source: 'bundler',
      severity: 'error',
      message: message.payload.errorMessage || 'HMR 热更新编译失败',
      serviceId,
      timestamp: now,
      count: 1,
    };
  }
  return null;
}
