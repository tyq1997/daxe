import { z } from 'zod';
import {
  PreviewKindSchema,
  RelativeSafePathSchema,
  StudioAdapterIdSchema,
  StudioIdentifierSchema,
  StudioIdSchema,
  StudioTimestampSchema,
  type PreviewKind,
  type StudioAbortSignal,
  type StudioProjectType,
} from './common.ts';
import {
  StudioProjectConfigSchema,
  StudioServiceConfigSchema,
  type StudioServiceConfig,
} from './project-config.ts';

/** 运行时生命周期状态机。 */
export const RUNTIME_PHASES = [
  'idle',
  'preparing',
  'installing',
  'starting',
  'ready',
  'reloading',
  'building',
  'stopping',
  'stopped',
  'sleeping',
  'error',
] as const;
export const RuntimePhaseSchema = z.enum(RUNTIME_PHASES);
export type RuntimePhase = z.infer<typeof RuntimePhaseSchema>;

/** 合法的运行时状态迁移表（供服务端运行管理器与前端状态显示共享）。 */
export const RUNTIME_PHASE_TRANSITIONS: Readonly<Record<RuntimePhase, readonly RuntimePhase[]>> = {
  idle: ['preparing', 'installing', 'starting', 'building', 'stopped', 'error'],
  preparing: ['installing', 'starting', 'stopping', 'error'],
  installing: ['starting', 'stopping', 'error'],
  starting: ['ready', 'stopping', 'stopped', 'error'],
  ready: ['reloading', 'building', 'stopping', 'sleeping', 'error'],
  reloading: ['ready', 'starting', 'stopping', 'error'],
  building: ['ready', 'idle', 'stopped', 'error'],
  stopping: ['stopped', 'sleeping', 'error'],
  stopped: ['idle', 'preparing', 'installing', 'starting', 'building'],
  sleeping: ['preparing', 'starting', 'stopped', 'idle'],
  error: ['idle', 'preparing', 'installing', 'starting', 'stopping', 'stopped'],
};

/** 检查运行时状态迁移是否合法。 */
export function canTransitionRuntimePhase(from: RuntimePhase, to: RuntimePhase): boolean {
  if (from === to) return true;
  return RUNTIME_PHASE_TRANSITIONS[from].includes(to);
}

/** 判断运行时阶段是否处于活跃占用槽位状态。 */
export function isRuntimePhaseActive(phase: RuntimePhase): boolean {
  return (
    phase === 'preparing' ||
    phase === 'installing' ||
    phase === 'starting' ||
    phase === 'ready' ||
    phase === 'reloading' ||
    phase === 'building'
  );
}

/** 文件变更触发的四级更新策略（从小到大递增破坏性与成本）。 */
export const RELOAD_LEVELS = [
  'L1_HMR',
  'L2_RELOAD',
  'L3_REINSTALL_RESTART',
  'L4_FULL_BUILD',
] as const;
export const ReloadLevelSchema = z.enum(RELOAD_LEVELS);
export type ReloadLevel = z.infer<typeof ReloadLevelSchema>;

const RELOAD_LEVEL_RANK: Readonly<Record<ReloadLevel, number>> = {
  L1_HMR: 1,
  L2_RELOAD: 2,
  L3_REINSTALL_RESTART: 3,
  L4_FULL_BUILD: 4,
};

/** 比较两个更新级别（返回负数表示 a 更轻量，正数表示 a 更重）。 */
export function compareReloadLevel(a: ReloadLevel, b: ReloadLevel): number {
  return RELOAD_LEVEL_RANK[a] - RELOAD_LEVEL_RANK[b];
}

/** 取一组文件变更中的最高更新级别；空数组默认返回 L1_HMR。 */
export function maxReloadLevel(levels: readonly ReloadLevel[]): ReloadLevel {
  let current: ReloadLevel = 'L1_HMR';
  for (const level of levels) {
    if (RELOAD_LEVEL_RANK[level] > RELOAD_LEVEL_RANK[current]) {
      current = level;
    }
  }
  return current;
}

/** 目标执行设备标识：默认 `'local'`，预留远程设备/云电脑/真机设备 ID。 */
export const TargetDeviceIdSchema = z.union([z.literal('local'), StudioIdSchema]);
export type TargetDeviceId = z.infer<typeof TargetDeviceIdSchema>;

/** 适配器执行上下文（预留 `worktreeId` 与 `targetDeviceId`，避免后续改造破坏签名）。 */
export const ExecutionContextSchema = z.object({
  projectId: StudioIdSchema,
  studioProjectId: StudioIdSchema.optional(),
  sessionId: StudioIdSchema,
  serviceId: StudioIdentifierSchema,
  projectRoot: z.string().trim().min(1, 'projectRoot 不能为空'),
  serviceCwd: z.string().trim().min(1, 'serviceCwd 不能为空'),
  worktreeId: StudioIdSchema.nullable().default(null),
  targetDeviceId: TargetDeviceIdSchema.default('local'),
  config: StudioProjectConfigSchema,
  service: StudioServiceConfigSchema,
  preferredPort: z.number().int().min(1).max(65535).optional(),
  proxyPort: z.number().int().min(1).max(65535).optional(),
  sessionNonce: z.string().min(8).max(256).optional(),
  /** 仅运行态由服务端从加密密钥库注入的环境变量，绝不落盘到 `.daxe/project.yaml`。 */
  resolvedEnv: z.record(z.string(), z.string()).optional(),
});
export type ExecutionContext = z.infer<typeof ExecutionContextSchema>;
export type ExecutionContextInput = z.input<typeof ExecutionContextSchema>;

/** 预览承载面能力声明（前端 PreviewSurface 据此决定工具栏功能显隐）。 */
export const PreviewCapabilitiesSchema = z.object({
  supportsInspector: z.boolean().default(true),
  supportsScreenshot: z.boolean().default(true),
  supportsHmr: z.boolean().default(false),
  supportsViewportSwitch: z.boolean().default(true),
  supportsAnnotations: z.boolean().default(true),
});
export type PreviewCapabilities = z.infer<typeof PreviewCapabilitiesSchema>;

/** 预览目标描述：Web / 移动端设备流 / 桌面窗口捕获 / API 控制台统一抽象。 */
export const PreviewTargetSchema = z
  .object({
    kind: PreviewKindSchema,
    sessionId: StudioIdSchema,
    serviceId: StudioIdentifierSchema,
    /** Web / API 控制台可访问地址（隔离预览代理 URL，如 http://127.0.0.1:<proxyPort>）。 */
    url: z.string().url().optional(),
    /** 上游实际服务地址（仅供服务端内部记录，前端不得绕过 Proxy 直连）。 */
    upstreamUrl: z.string().url().optional(),
    proxyPort: z.number().int().min(1).max(65535).optional(),
    upstreamPort: z.number().int().min(1).max(65535).optional(),
    sessionNonce: z.string().min(8).max(256).optional(),
    /** 预留：设备画面流（如 scrcpy / WebRTC / MJPEG）地址。 */
    streamUrl: z.string().url().optional(),
    /** 预留：桌面/游戏窗口句柄标识。 */
    windowHandle: z.string().min(1).max(256).optional(),
    title: z.string().max(256).optional(),
    route: z.string().max(512).default('/'),
    capabilities: PreviewCapabilitiesSchema.default({
      supportsInspector: true,
      supportsScreenshot: true,
      supportsHmr: false,
      supportsViewportSwitch: true,
      supportsAnnotations: true,
    }),
  })
  .superRefine((target, ctx) => {
    if (target.kind === 'web' && !target.url) {
      ctx.addIssue({
        code: 'custom',
        path: ['url'],
        message: 'Web 预览目标必须提供代理访问地址 url',
      });
    }
  });
export type PreviewTarget = z.infer<typeof PreviewTargetSchema>;
export type PreviewTargetInput = z.input<typeof PreviewTargetSchema>;

/** 诊断错误来源。 */
export const STUDIO_DIAGNOSTIC_SOURCES = [
  'compiler',
  'typescript',
  'bundler',
  'runtime',
  'console',
  'network',
  'adapter',
  'bridge',
  'build',
] as const;
export const StudioDiagnosticSourceSchema = z.enum(STUDIO_DIAGNOSTIC_SOURCES);
export type StudioDiagnosticSource = z.infer<typeof StudioDiagnosticSourceSchema>;

/** 诊断严重级别。 */
export const STUDIO_DIAGNOSTIC_SEVERITIES = ['error', 'warning', 'info'] as const;
export const StudioDiagnosticSeveritySchema = z.enum(STUDIO_DIAGNOSTIC_SEVERITIES);
export type StudioDiagnosticSeverity = z.infer<typeof StudioDiagnosticSeveritySchema>;

/** 跨编译期与运行期的统一诊断模型（汇总至诊断接口、SSE、前端底部面板与 MCP `studio_get_errors`）。 */
export const StudioDiagnosticSchema = z.object({
  id: StudioIdSchema,
  source: StudioDiagnosticSourceSchema,
  severity: StudioDiagnosticSeveritySchema.default('error'),
  message: z.string().min(1).max(8000),
  code: z.string().max(128).optional(),
  file: z.string().max(512).optional(),
  line: z.number().int().min(1).optional(),
  column: z.number().int().min(1).optional(),
  stack: z.string().max(32_000).optional(),
  url: z.string().max(2048).optional(),
  httpStatus: z.number().int().min(100).max(599).optional(),
  method: z.string().max(16).optional(),
  serviceId: StudioIdentifierSchema.optional(),
  timestamp: StudioTimestampSchema,
  count: z.number().int().min(1).default(1),
});
export type StudioDiagnostic = z.infer<typeof StudioDiagnosticSchema>;
export type StudioDiagnosticInput = z.input<typeof StudioDiagnosticSchema>;

/** 文件变更记录（供 `StudioAdapter.classifyChange` 判定四级更新策略）。 */
export const StudioFileChangeSchema = z.object({
  path: RelativeSafePathSchema,
  kind: z.enum(['create', 'modify', 'delete']),
});
export type StudioFileChange = z.infer<typeof StudioFileChangeSchema>;

/** 构建产物文件摘要。 */
export const StudioBuildArtifactSchema = z.object({
  path: RelativeSafePathSchema,
  sizeBytes: z.number().int().min(0),
});
export type StudioBuildArtifact = z.infer<typeof StudioBuildArtifactSchema>;

/** 构建结果。 */
export const StudioBuildResultSchema = z.object({
  ok: z.boolean(),
  durationMs: z.number().int().min(0),
  outputDir: RelativeSafePathSchema.optional(),
  artifacts: z.array(StudioBuildArtifactSchema).default([]),
  diagnostics: z.array(StudioDiagnosticSchema).default([]),
  logs: z.array(z.string()).default([]),
});
export type StudioBuildResult = z.infer<typeof StudioBuildResultSchema>;

/** 产物预览（如 `vite preview`）启动参数。 */
export interface StudioBuildPreviewOptions {
  /** 产物目录绝对路径（必须位于项目根目录内）。 */
  outputDir: string;
  /** 本地监听端口（由运行时分配）。 */
  port: number;
  /** 监听主机，默认 127.0.0.1。 */
  host?: string;
}

/** 产物预览启动结果。 */
export interface StudioBuildPreviewStartResult {
  pid?: number | null;
  url?: string;
}

/** 运行会话实时状态快照。 */
export const StudioRuntimeStatusSchema = z.object({
  sessionId: StudioIdSchema,
  serviceId: StudioIdentifierSchema,
  phase: RuntimePhaseSchema,
  previewTarget: PreviewTargetSchema.nullable().default(null),
  pid: z.number().int().positive().nullable().optional(),
  startedAt: StudioTimestampSchema.nullable().optional(),
  lastActiveAt: StudioTimestampSchema.nullable().optional(),
  lastHmrDurationMs: z.number().int().min(0).nullable().optional(),
  errorCount: z.number().int().min(0).default(0),
  warningCount: z.number().int().min(0).default(0),
  message: z.string().max(1000).optional(),
});
export type StudioRuntimeStatus = z.infer<typeof StudioRuntimeStatusSchema>;

/** 桌面原生区域截图与无头降级截图共用的安全矩形约束。 */
export const StudioScreenshotRectSchema = z.object({
  x: z.number().finite().min(0),
  y: z.number().finite().min(0),
  width: z.number().finite().positive().max(16_384),
  height: z.number().finite().positive().max(16_384),
});
export type StudioScreenshotRect = z.infer<typeof StudioScreenshotRectSchema>;

/** 截图资产结果契约（S5 / S6 / S7 / S8 共用）。 */
export const StudioScreenshotResultSchema = z.object({
  assetId: StudioIdSchema,
  sessionId: StudioIdSchema,
  channel: z.enum(['desktop-native', 'playwright-headless']),
  mimeType: z.literal('image/png').default('image/png'),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  capturedAt: StudioTimestampSchema,
  url: z.string().optional(),
});
export type StudioScreenshotResult = z.infer<typeof StudioScreenshotResultSchema>;

/** 运行日志流单条记录。 */
export interface StudioAdapterLogEntry {
  stream: 'stdout' | 'stderr' | 'system';
  line: string;
  timestamp: string;
  serviceId: string;
}

/** 适配器探测输入（纯数据摘要，保持接口无 Node 依赖）。 */
export interface StudioAdapterDetectInput {
  projectRoot: string;
  /** 根目录及关键子目录的相对文件路径清单。 */
  files: readonly string[];
  /** 已读取的 `package.json`（若存在）。 */
  packageJson?: Record<string, unknown> | null;
}

/** 适配器探测结果。 */
export interface StudioAdapterDetectResult {
  matched: boolean;
  /** 置信度 0..1，数值越高越优先推荐。 */
  confidence: number;
  reason?: string;
  suggestedService?: Partial<StudioServiceConfig>;
}

/** 适配器启动返回结果。 */
export interface StudioAdapterStartResult {
  phase: RuntimePhase;
  previewTarget: PreviewTarget | null;
  pid?: number | null;
  upstreamPort?: number;
}

/** 适配器运行期回调钩子（用于向上层转发日志、状态变化与诊断）。 */
export interface StudioAdapterHooks {
  onPhaseChange?: (phase: RuntimePhase, message?: string) => void;
  onLog?: (entry: StudioAdapterLogEntry) => void;
  onDiagnostic?: (diagnostic: StudioDiagnostic) => void;
  onClearDiagnostics?: (sources?: readonly StudioDiagnostic['source'][]) => void;
  signal?: StudioAbortSignal;
}

/**
 * 统一运行时适配器契约（`StudioAdapter`）：
 * Web（`vite-web` / `generic-web`）首发实现，后续 Electron / Flutter / Godot / Server / AI
 * 均通过注册新适配器无缝扩展，不改动运行时主调度器。
 */
export interface StudioAdapter {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly projectTypes: readonly StudioProjectType[];
  readonly previewKind: PreviewKind;
  detect(input: StudioAdapterDetectInput): Promise<StudioAdapterDetectResult>;
  start(ctx: ExecutionContext, hooks?: StudioAdapterHooks): Promise<StudioAdapterStartResult>;
  stop(ctx: ExecutionContext): Promise<void>;
  reload(ctx: ExecutionContext, level: ReloadLevel): Promise<void>;
  classifyChange(changes: readonly StudioFileChange[], ctx?: ExecutionContext): ReloadLevel;
  build?(ctx: ExecutionContext, hooks?: StudioAdapterHooks): Promise<StudioBuildResult>;
  /** 可选：以静态服务方式预览已构建产物（Vite Web 适配器实现 `vite preview`）。 */
  startBuildPreview?(
    ctx: ExecutionContext,
    options: StudioBuildPreviewOptions,
    hooks?: StudioAdapterHooks,
  ): Promise<StudioBuildPreviewStartResult>;
  /** 可选：停止产物预览进程并释放端口。 */
  stopBuildPreview?(ctx: ExecutionContext): Promise<void>;
  getStatus(sessionId: string): Promise<StudioRuntimeStatus | null>;
  getDiagnostics?(sessionId: string): Promise<StudioDiagnostic[]>;
}

/** 运行时适配器注册表（纯内存实现，前后端均可复用）。 */
export class StudioAdapterRegistry {
  private readonly adapters = new Map<string, StudioAdapter>();

  register(adapter: StudioAdapter, options: { override?: boolean } = {}): void {
    const parsedId = StudioAdapterIdSchema.parse(adapter.id);
    if (this.adapters.has(parsedId) && !options.override) {
      throw new Error(`适配器 "${parsedId}" 已注册，如需覆盖请传入 { override: true }`);
    }
    this.adapters.set(parsedId, adapter);
  }

  unregister(adapterId: string): boolean {
    return this.adapters.delete(adapterId);
  }

  get(adapterId: string): StudioAdapter | undefined {
    return this.adapters.get(adapterId);
  }

  has(adapterId: string): boolean {
    return this.adapters.has(adapterId);
  }

  list(filter?: { projectType?: StudioProjectType; previewKind?: PreviewKind }): StudioAdapter[] {
    const all = [...this.adapters.values()];
    if (!filter) return all;
    return all.filter((adapter) => {
      if (filter.projectType && !adapter.projectTypes.includes(filter.projectType)) return false;
      if (filter.previewKind && adapter.previewKind !== filter.previewKind) return false;
      return true;
    });
  }
}
