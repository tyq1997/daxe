import { z } from 'zod';
import { StudioIdSchema, StudioTimestampSchema } from './common.ts';
import { StudioDiagnosticSchema } from './adapter.ts';

/** 父窗口（Daxe 壳）与跨源沙箱预览 iframe 通信的固定信道标识。 */
export const STUDIO_BRIDGE_CHANNEL = 'daxe-studio' as const;
export const STUDIO_BRIDGE_PROTOCOL_VERSION = 1 as const;

/** Inspector 交互模式。 */
export const INSPECTOR_MODES = ['off', 'pick', 'annotate'] as const;
export const InspectorModeSchema = z.enum(INSPECTOR_MODES);
export type InspectorMode = z.infer<typeof InspectorModeSchema>;

/** 元素视口边界框（用于高亮浮层及 S5 精准裁剪截图）。 */
export const BoundingBoxSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().min(0),
  height: z.number().finite().min(0),
  devicePixelRatio: z.number().finite().positive().max(8).optional(),
  viewportWidth: z.number().finite().positive().optional(),
  viewportHeight: z.number().finite().positive().optional(),
});
export type BoundingBox = z.infer<typeof BoundingBoxSchema>;

/** 源码定位信息：优先 AST 编译期注入，其次组件树，静态页优雅降级为 DOM。 */
export const SourceLocationSchema = z.object({
  file: z.string().trim().min(1).max(512),
  line: z.number().int().min(1),
  column: z.number().int().min(1).optional(),
  componentName: z.string().trim().min(1).max(200).optional(),
  framework: z.enum(['react', 'vue', 'svelte', 'html', 'unknown']).default('unknown'),
  resolution: z.enum(['ast', 'fiber', 'dom-fallback']).default('ast'),
});
export type SourceLocation = z.infer<typeof SourceLocationSchema>;

/** 跨平台统一的元素点选载荷（支持 React+Vite AST 定位与静态 HTML 降级模式）。 */
export const ElementSelectionPayloadSchema = z.object({
  elementPath: z.string().trim().min(1, 'elementPath 不能为空').max(2000),
  tagName: z.string().trim().min(1, 'tagName 不能为空').max(64),
  id: z.string().max(256).optional(),
  classNames: z.array(z.string().max(256)).max(200).default([]),
  textPreview: z.string().max(500).optional(),
  attributes: z.record(z.string().max(128), z.string().max(1000)).optional(),
  componentName: z.string().trim().min(1).max(200).optional(),
  componentStack: z.array(z.string().max(200)).max(100).default([]),
  source: SourceLocationSchema.optional(),
  computedStyle: z.record(z.string().max(128), z.string().max(512)).default({}),
  boundingBox: BoundingBoxSchema,
  route: z.string().max(512).optional(),
  url: z.string().max(2048).optional(),
  capturedAt: StudioTimestampSchema.optional(),
  screenshotAssetId: StudioIdSchema.optional(),
  screenshotDataUrl: z.string().max(2_000_000).optional(),
});
export type ElementSelectionPayload = z.infer<typeof ElementSelectionPayloadSchema>;
export type ElementSelectionPayloadInput = z.input<typeof ElementSelectionPayloadSchema>;

/** 页面元素批注状态（参考 agentation 队列模型）。 */
export const STUDIO_ANNOTATION_STATUSES = [
  'pending',
  'in_progress',
  'resolved',
  'dismissed',
] as const;
export const StudioAnnotationStatusSchema = z.enum(STUDIO_ANNOTATION_STATUSES);
export type StudioAnnotationStatus = z.infer<typeof StudioAnnotationStatusSchema>;

/** 批注严重级别。 */
export const STUDIO_ANNOTATION_SEVERITIES = ['info', 'suggestion', 'issue', 'blocker'] as const;
export const StudioAnnotationSeveritySchema = z.enum(STUDIO_ANNOTATION_SEVERITIES);
export type StudioAnnotationSeverity = z.infer<typeof StudioAnnotationSeveritySchema>;

/** 结构化页面批注（S6 落库与展示，S7 由 AI MCP 读取并核销）。 */
export const StudioAnnotationSchema = z.object({
  id: StudioIdSchema,
  projectId: StudioIdSchema,
  sessionId: StudioIdSchema.optional(),
  route: z.string().trim().min(1).max(512).default('/'),
  status: StudioAnnotationStatusSchema.default('pending'),
  severity: StudioAnnotationSeveritySchema.default('issue'),
  comment: z.string().trim().min(1, '批注内容不能为空').max(4000),
  resolutionNote: z.string().max(4000).optional(),
  element: ElementSelectionPayloadSchema,
  screenshotAssetId: StudioIdSchema.optional(),
  authorType: z.enum(['user', 'agent']).default('user'),
  authorId: StudioIdSchema.optional(),
  resolvedBy: StudioIdSchema.optional(),
  createdAt: StudioTimestampSchema,
  updatedAt: StudioTimestampSchema,
  resolvedAt: StudioTimestampSchema.nullable().optional(),
});
export type StudioAnnotation = z.infer<typeof StudioAnnotationSchema>;
export type StudioAnnotationInput = z.input<typeof StudioAnnotationSchema>;

/** 同步到预览页浮层的轻量批注标记。 */
export const BridgeAnnotationMarkerSchema = z.object({
  id: StudioIdSchema,
  status: StudioAnnotationStatusSchema,
  selector: z.string().trim().min(1).max(2000),
  comment: z.string().max(500),
  index: z.number().int().min(1).optional(),
});
export type BridgeAnnotationMarker = z.infer<typeof BridgeAnnotationMarkerSchema>;

/** 会话 Nonce 校验（防止非本会话页面或第三方脚本伪造 Bridge 消息）。 */
export const BridgeNonceSchema = z.string().min(8, 'nonce 长度不足').max(256);

const BridgeEnvelopeBase = {
  channel: z.literal(STUDIO_BRIDGE_CHANNEL),
  version: z.literal(STUDIO_BRIDGE_PROTOCOL_VERSION).default(STUDIO_BRIDGE_PROTOCOL_VERSION),
  nonce: BridgeNonceSchema,
} as const;

/** Host（Daxe 壳） → Preview（隔离沙箱 iframe）消息契约。 */
export const StudioHostToPreviewMessageSchema = z.discriminatedUnion('type', [
  z
    .object({
      ...BridgeEnvelopeBase,
      type: z.literal('host:ping'),
      payload: z.object({ timestamp: z.number().finite() }),
    })
    .strict(),
  z
    .object({
      ...BridgeEnvelopeBase,
      type: z.literal('inspector:set-mode'),
      payload: z.object({ mode: InspectorModeSchema }),
    })
    .strict(),
  z
    .object({
      ...BridgeEnvelopeBase,
      type: z.literal('inspector:highlight'),
      payload: z.object({
        selector: z.string().max(2000).optional(),
        annotationId: StudioIdSchema.optional(),
        clear: z.boolean().optional(),
      }),
    })
    .strict(),
  z
    .object({
      ...BridgeEnvelopeBase,
      type: z.literal('inspector:unlock'),
      payload: z.object({}).strict().default({}),
    })
    .strict(),
  z
    .object({
      ...BridgeEnvelopeBase,
      type: z.literal('inspector:sync-annotations'),
      payload: z.object({
        annotations: z.array(BridgeAnnotationMarkerSchema).max(500),
      }),
    })
    .strict(),
  z
    .object({
      ...BridgeEnvelopeBase,
      type: z.literal('inspector:sync-routes'),
      payload: z.object({
        routes: z
          .array(
            z.object({
              path: z.string().max(512),
              label: z.string().max(120),
              isBlank: z.boolean().optional(),
            }),
          )
          .max(200),
      }),
    })
    .strict(),
  z
    .object({
      ...BridgeEnvelopeBase,
      type: z.literal('preview:navigate'),
      payload: z.object({
        route: z.string().trim().min(1).max(2048),
        replace: z.boolean().default(false),
      }),
    })
    .strict(),
  z
    .object({
      ...BridgeEnvelopeBase,
      type: z.literal('preview:reload'),
      payload: z.object({
        hard: z.boolean().default(false),
      }),
    })
    .strict(),
  z
    .object({
      ...BridgeEnvelopeBase,
      type: z.literal('preview:set-theme'),
      payload: z.object({
        theme: z.enum(['light', 'dark', 'system']),
      }),
    })
    .strict(),
]);
export type StudioHostToPreviewMessage = z.infer<typeof StudioHostToPreviewMessageSchema>;
export type StudioHostToPreviewMessageType = StudioHostToPreviewMessage['type'];

/** Preview 侧上报诊断载荷（允许不带 id，由宿主机补充）。 */
const BridgeRuntimeDiagnosticSchema = StudioDiagnosticSchema.extend({
  id: StudioIdSchema.optional(),
});

/** Preview（隔离沙箱 iframe） → Host（Daxe 壳）消息契约。 */
export const StudioPreviewToHostMessageSchema = z.discriminatedUnion('type', [
  z
    .object({
      ...BridgeEnvelopeBase,
      type: z.literal('bridge:ready'),
      payload: z.object({
        url: z.string().max(2048),
        route: z.string().max(512),
        title: z.string().max(256).optional(),
        viewport: z.object({
          width: z.number().finite().positive(),
          height: z.number().finite().positive(),
          devicePixelRatio: z.number().finite().positive().max(8).optional(),
        }),
        supportsAstLoc: z.boolean().default(false),
        discoveredRoutes: z.array(z.string().max(512)).max(200).optional(),
      }),
    })
    .strict(),
  z
    .object({
      ...BridgeEnvelopeBase,
      type: z.literal('bridge:pong'),
      payload: z.object({ timestamp: z.number().finite() }),
    })
    .strict(),
  z
    .object({
      ...BridgeEnvelopeBase,
      type: z.literal('nav:changed'),
      payload: z.object({
        url: z.string().max(2048),
        route: z.string().max(512),
        title: z.string().max(256).optional(),
      }),
    })
    .strict(),
  z
    .object({
      ...BridgeEnvelopeBase,
      type: z.literal('hmr:update'),
      payload: z.object({
        status: z.enum(['updating', 'updated', 'error', 'full-reload']),
        durationMs: z.number().finite().min(0).optional(),
        modules: z.array(z.string().max(512)).max(200).optional(),
        errorMessage: z.string().max(4000).optional(),
      }),
    })
    .strict(),
  z
    .object({
      ...BridgeEnvelopeBase,
      type: z.literal('inspector:hover'),
      payload: z.object({
        element: ElementSelectionPayloadSchema.nullable(),
      }),
    })
    .strict(),
  z
    .object({
      ...BridgeEnvelopeBase,
      type: z.literal('inspector:select'),
      payload: z.object({
        element: ElementSelectionPayloadSchema,
        mode: z.enum(['pick', 'annotate']),
      }),
    })
    .strict(),
  z
    .object({
      ...BridgeEnvelopeBase,
      type: z.literal('inspector:edit'),
      payload: z.object({
        element: ElementSelectionPayloadSchema,
        changes: z.object({
          dx: z.number().finite().optional(),
          dy: z.number().finite().optional(),
          scale: z.number().finite().positive().optional(),
          originalText: z.string().max(4000).optional(),
          newText: z.string().max(4000).optional(),
          targetRoute: z.string().max(512).optional(),
        }),
      }),
    })
    .strict(),
  z
    .object({
      ...BridgeEnvelopeBase,
      type: z.literal('runtime:error'),
      payload: z.object({
        diagnostic: BridgeRuntimeDiagnosticSchema,
      }),
    })
    .strict(),
  z
    .object({
      ...BridgeEnvelopeBase,
      type: z.literal('console:error'),
      payload: z.object({
        level: z.enum(['error', 'warn']).default('error'),
        message: z.string().min(1).max(8000),
        args: z.array(z.string().max(2000)).max(20).optional(),
        stack: z.string().max(32_000).optional(),
        timestamp: StudioTimestampSchema,
      }),
    })
    .strict(),
  z
    .object({
      ...BridgeEnvelopeBase,
      type: z.literal('network:error'),
      payload: z.object({
        method: z.string().min(1).max(16),
        url: z.string().min(1).max(2048),
        status: z.number().int().min(0).max(599).optional(),
        statusText: z.string().max(256).optional(),
        message: z.string().min(1).max(2000),
        durationMs: z.number().finite().min(0).optional(),
        timestamp: StudioTimestampSchema,
      }),
    })
    .strict(),
]);
export type StudioPreviewToHostMessage = z.infer<typeof StudioPreviewToHostMessageSchema>;
export type StudioPreviewToHostMessageType = StudioPreviewToHostMessage['type'];

/** 双向 Bridge 消息总契约。 */
export const StudioBridgeMessageSchema = z.union([
  StudioHostToPreviewMessageSchema,
  StudioPreviewToHostMessageSchema,
]);
export type StudioBridgeMessage = z.infer<typeof StudioBridgeMessageSchema>;

/** 恒定时间字符串比对（纯 JS，无 Node 依赖），用于校验 `nonce`。 */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/** 快速判断 `postMessage` 原始数据是否带有 `channel: 'daxe-studio'` 信封。 */
export function isStudioBridgeEnvelope(
  raw: unknown,
): raw is { channel: typeof STUDIO_BRIDGE_CHANNEL; nonce: unknown; type: unknown } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  return (raw as Record<string, unknown>)['channel'] === STUDIO_BRIDGE_CHANNEL;
}

export type BridgeMessageRejectionReason = 'invalid_channel' | 'nonce_mismatch' | 'invalid_payload';

export type ParseBridgeMessageResult<T> =
  { ok: true; message: T } | { ok: false; reason: BridgeMessageRejectionReason; error: string };

function verifyAndParseBridgeMessage<T>(
  raw: unknown,
  expectedNonce: string,
  schema: z.ZodType<T>,
): ParseBridgeMessageResult<T> {
  if (!isStudioBridgeEnvelope(raw)) {
    return {
      ok: false,
      reason: 'invalid_channel',
      error: `消息信道不匹配，期望 channel="${STUDIO_BRIDGE_CHANNEL}"`,
    };
  }
  if (
    typeof expectedNonce !== 'string' ||
    expectedNonce.length < 8 ||
    typeof raw.nonce !== 'string' ||
    !constantTimeEqual(raw.nonce, expectedNonce)
  ) {
    return {
      ok: false,
      reason: 'nonce_mismatch',
      error: 'Bridge 消息 nonce 校验失败，已拒绝处理',
    };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      reason: 'invalid_payload',
      error: parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '$'}: ${issue.message}`)
        .join('; '),
    };
  }
  return { ok: true, message: parsed.data };
}

/** 校验并解析「Host → Preview」消息（强制校验 `channel` 与 `nonce`）。 */
export function parseHostToPreviewMessage(
  raw: unknown,
  expectedNonce: string,
): ParseBridgeMessageResult<StudioHostToPreviewMessage> {
  return verifyAndParseBridgeMessage(raw, expectedNonce, StudioHostToPreviewMessageSchema);
}

/** 校验并解析「Preview → Host」消息（强制校验 `channel` 与 `nonce`）。 */
export function parsePreviewToHostMessage(
  raw: unknown,
  expectedNonce: string,
): ParseBridgeMessageResult<StudioPreviewToHostMessage> {
  return verifyAndParseBridgeMessage(raw, expectedNonce, StudioPreviewToHostMessageSchema);
}

type MessagePayloadByType<
  M extends { type: string; payload: unknown },
  T extends M['type'],
> = Extract<M, { type: T }>['payload'];

/** 构造经 Zod 校验的「Host → Preview」标准消息。 */
export function createHostToPreviewMessage<T extends StudioHostToPreviewMessageType>(
  nonce: string,
  type: T,
  payload: MessagePayloadByType<StudioHostToPreviewMessage, T>,
): Extract<StudioHostToPreviewMessage, { type: T }> {
  return StudioHostToPreviewMessageSchema.parse({
    channel: STUDIO_BRIDGE_CHANNEL,
    version: STUDIO_BRIDGE_PROTOCOL_VERSION,
    nonce,
    type,
    payload,
  }) as Extract<StudioHostToPreviewMessage, { type: T }>;
}

/** 构造经 Zod 校验的「Preview → Host」标准消息。 */
export function createPreviewToHostMessage<T extends StudioPreviewToHostMessageType>(
  nonce: string,
  type: T,
  payload: MessagePayloadByType<StudioPreviewToHostMessage, T>,
): Extract<StudioPreviewToHostMessage, { type: T }> {
  return StudioPreviewToHostMessageSchema.parse({
    channel: STUDIO_BRIDGE_CHANNEL,
    version: STUDIO_BRIDGE_PROTOCOL_VERSION,
    nonce,
    type,
    payload,
  }) as Extract<StudioPreviewToHostMessage, { type: T }>;
}
