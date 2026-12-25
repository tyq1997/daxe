import { z } from 'zod';
import {
  PreviewKindSchema,
  StudioAdapterIdSchema,
  StudioPlatformTargetSchema,
  StudioProjectTypeSchema,
  StudioSlugSchema,
  type StudioProjectType,
} from './common.ts';

/** 项目类型开放状态。 */
export const PROJECT_TYPE_STATUSES = ['available', 'beta', 'coming_soon', 'experimental'] as const;
export const ProjectTypeStatusSchema = z.enum(PROJECT_TYPE_STATUSES);
export type ProjectTypeStatus = z.infer<typeof ProjectTypeStatusSchema>;

/** 项目类型注册描述符（向导与市场筛选的数据驱动元信息）。 */
export const ProjectTypeDescriptorSchema = z
  .object({
    /** 注册唯一键：内置类型与 `type` 同名（如 `web`），扩展子类可用自定义 slug（如 `miniapp`）。 */
    id: StudioSlugSchema.optional(),
    type: StudioProjectTypeSchema,
    name: z.string().trim().min(1, '项目类型名称不能为空').max(80),
    shortName: z.string().trim().min(1).max(40),
    description: z.string().max(500).default(''),
    status: ProjectTypeStatusSchema.default('coming_soon'),
    enabled: z.boolean().default(false),
    defaultPreviewKind: PreviewKindSchema,
    supportedPreviewKinds: z.array(PreviewKindSchema).min(1),
    supportedAdapters: z.array(StudioAdapterIdSchema).default([]),
    defaultPlatforms: z.array(StudioPlatformTargetSchema).default([]),
    icon: z.string().trim().min(1).max(64).optional(),
    order: z.number().int().min(0).max(10_000).default(100),
  })
  .transform((val) => ({
    ...val,
    id: val.id ?? val.type,
  }))
  .superRefine((val, ctx) => {
    if (!val.supportedPreviewKinds.includes(val.defaultPreviewKind)) {
      ctx.addIssue({
        code: 'custom',
        path: ['defaultPreviewKind'],
        message: `defaultPreviewKind ("${val.defaultPreviewKind}") 必须包含在 supportedPreviewKinds 中`,
      });
    }
    if (val.enabled && val.status === 'coming_soon') {
      ctx.addIssue({
        code: 'custom',
        path: ['status'],
        message: '已启用的项目类型不能保持 coming_soon 状态',
      });
    }
  });

export type ProjectTypeDescriptor = z.output<typeof ProjectTypeDescriptorSchema>;
export type ProjectTypeDescriptorInput = z.input<typeof ProjectTypeDescriptorSchema>;

/** 首发内置项目类型表：仅开放 `web`，其余类型保留协议级扩展占位。 */
export const BUILTIN_PROJECT_TYPE_DESCRIPTORS: readonly ProjectTypeDescriptor[] = [
  ProjectTypeDescriptorSchema.parse({
    id: 'web',
    type: 'web',
    name: '网站 / Web 应用',
    shortName: 'Web',
    description: '现代前端网站、落地页、管理后台与单页工具（React / Vite / 静态 HTML）',
    status: 'available',
    enabled: true,
    defaultPreviewKind: 'web',
    supportedPreviewKinds: ['web'],
    supportedAdapters: ['vite-web', 'generic-web'],
    defaultPlatforms: ['web'],
    icon: 'globe',
    order: 10,
  }),
  ProjectTypeDescriptorSchema.parse({
    id: 'app',
    type: 'app',
    name: '桌面与移动 App',
    shortName: 'App',
    description: '桌面应用与移动端跨平台应用（Electron / Flutter / React Native，扩展占位）',
    status: 'coming_soon',
    enabled: false,
    defaultPreviewKind: 'device-stream',
    supportedPreviewKinds: ['device-stream', 'window-capture', 'web'],
    supportedAdapters: [],
    defaultPlatforms: ['desktop', 'ios', 'android'],
    icon: 'smartphone',
    order: 20,
  }),
  ProjectTypeDescriptorSchema.parse({
    id: 'game',
    type: 'game',
    name: '游戏与互动体验',
    shortName: '游戏',
    description: '2D/3D 网页与原生游戏项目（Canvas / WebGL / Godot，扩展占位）',
    status: 'coming_soon',
    enabled: false,
    defaultPreviewKind: 'window-capture',
    supportedPreviewKinds: ['window-capture', 'web'],
    supportedAdapters: [],
    defaultPlatforms: ['web', 'windows', 'macos'],
    icon: 'gamepad-2',
    order: 30,
  }),
  ProjectTypeDescriptorSchema.parse({
    id: 'server',
    type: 'server',
    name: '后端与 API 服务',
    shortName: '后端',
    description: 'REST / RPC / Worker 后端服务与接口调试台（扩展占位）',
    status: 'coming_soon',
    enabled: false,
    defaultPreviewKind: 'api-console',
    supportedPreviewKinds: ['api-console'],
    supportedAdapters: [],
    defaultPlatforms: ['server'],
    icon: 'server',
    order: 40,
  }),
  ProjectTypeDescriptorSchema.parse({
    id: 'ai',
    type: 'ai',
    name: 'AI 应用与 Agent',
    shortName: 'AI 应用',
    description: '生成式 UI、工作流与智能体应用（扩展占位）',
    status: 'coming_soon',
    enabled: false,
    defaultPreviewKind: 'web',
    supportedPreviewKinds: ['web', 'api-console'],
    supportedAdapters: [],
    defaultPlatforms: ['ai', 'web'],
    icon: 'sparkles',
    order: 50,
  }),
  ProjectTypeDescriptorSchema.parse({
    id: 'custom',
    type: 'custom',
    name: '自定义项目',
    shortName: '自定义',
    description: '由自定义 StudioAdapter 驱动的扩展工作区类型（扩展占位）',
    status: 'coming_soon',
    enabled: false,
    defaultPreviewKind: 'web',
    supportedPreviewKinds: ['web', 'device-stream', 'window-capture', 'api-console'],
    supportedAdapters: [],
    defaultPlatforms: ['custom'],
    icon: 'blocks',
    order: 60,
  }),
];

export interface ProjectTypeListOptions {
  /** 仅返回已启用的类型。 */
  enabledOnly?: boolean;
  /** 按顶层 `StudioProjectType` 过滤。 */
  projectType?: StudioProjectType;
}

/**
 * 项目类型注册表：
 * - 首发默认注册全部 6 大类型并仅开放 `web`；
 * - 后续接入 App / 游戏 / 后端 / AI 或自定义子类时，调用 `register()` 即可生效，向导与市场无需硬编码。
 */
export class ProjectTypeRegistry {
  private readonly entries = new Map<string, ProjectTypeDescriptor>();

  constructor(initial: readonly ProjectTypeDescriptorInput[] = BUILTIN_PROJECT_TYPE_DESCRIPTORS) {
    for (const item of initial) {
      const parsed = ProjectTypeDescriptorSchema.parse(item);
      this.entries.set(parsed.id, parsed);
    }
  }

  /** 注册新的项目类型或覆盖已有占位类型。 */
  register(
    descriptor: ProjectTypeDescriptorInput,
    options: { override?: boolean } = {},
  ): ProjectTypeDescriptor {
    const parsed = ProjectTypeDescriptorSchema.parse(descriptor);
    if (this.entries.has(parsed.id) && !options.override) {
      throw new Error(`项目类型 "${parsed.id}" 已存在，如需覆盖请传入 { override: true }`);
    }
    this.entries.set(parsed.id, parsed);
    return parsed;
  }

  /** 按 ID 查询项目类型描述符。 */
  get(id: string): ProjectTypeDescriptor | undefined {
    return this.entries.get(id);
  }

  /** 判断项目类型是否已注册。 */
  has(id: string): boolean {
    return this.entries.has(id);
  }

  /** 判断项目类型当前是否已开放启用。 */
  isEnabled(id: string): boolean {
    return this.entries.get(id)?.enabled === true;
  }

  /** 按 `order` 升序（同 order 按 `id` 字典序）列出项目类型。 */
  list(options: ProjectTypeListOptions = {}): ProjectTypeDescriptor[] {
    const rows = [...this.entries.values()].filter((entry) => {
      if (options.enabledOnly && !entry.enabled) return false;
      if (options.projectType && entry.type !== options.projectType) return false;
      return true;
    });
    return rows.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  }

  /** 移除指定项目类型。 */
  unregister(id: string): boolean {
    return this.entries.delete(id);
  }

  /** 复制一份独立注册表实例（便于测试或租户/扩展隔离）。 */
  clone(): ProjectTypeRegistry {
    return new ProjectTypeRegistry([...this.entries.values()]);
  }
}

/** 创建带默认内置类型的 `ProjectTypeRegistry` 实例。 */
export function createDefaultProjectTypeRegistry(): ProjectTypeRegistry {
  return new ProjectTypeRegistry(BUILTIN_PROJECT_TYPE_DESCRIPTORS);
}

/** 全局只读语义推荐使用的默认项目类型注册表快照（业务扩展建议基于 `createDefaultProjectTypeRegistry()` 独立实例化）。 */
export const defaultProjectTypeRegistry: ProjectTypeRegistry = createDefaultProjectTypeRegistry();
