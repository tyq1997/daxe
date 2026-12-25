import { z } from 'zod';
import {
  HttpUrlSchema,
  PreviewKindSchema,
  RelativeSafePathSchema,
  SemverSchema,
  StudioAdapterIdSchema,
  StudioIdSchema,
  StudioPlatformTargetSchema,
  StudioProjectTypeSchema,
  StudioSlugSchema,
  StudioTimestampSchema,
  type StudioAbortSignal,
  type StudioProjectType,
} from './common.ts';

/** 模板来源类型：覆盖官方内置、用户上传、本地项目导出、Git 仓库与外部模板市场源。 */
export const TEMPLATE_SOURCE_TYPES = [
  'builtin',
  'upload_zip',
  'local_project',
  'git_repo',
  'registry_remote',
] as const;
export const TemplateSourceTypeSchema = z.enum(TEMPLATE_SOURCE_TYPES);
export type TemplateSourceType = z.infer<typeof TemplateSourceTypeSchema>;

/** 模板与视觉风格可见范围。 */
export const TEMPLATE_VISIBILITIES = ['private', 'team', 'public'] as const;
export const TemplateVisibilitySchema = z.enum(TEMPLATE_VISIBILITIES);
export type TemplateVisibility = z.infer<typeof TemplateVisibilitySchema>;

/** 模板生命周期状态。 */
export const TEMPLATE_STATUSES = ['draft', 'published', 'archived', 'disabled'] as const;
export const TemplateStatusSchema = z.enum(TEMPLATE_STATUSES);
export type TemplateStatus = z.infer<typeof TemplateStatusSchema>;

/** 模板脚手架变量类型。 */
export const TEMPLATE_VARIABLE_TYPES = ['string', 'boolean', 'select', 'number'] as const;
export const TemplateVariableTypeSchema = z.enum(TEMPLATE_VARIABLE_TYPES);
export type TemplateVariableType = z.infer<typeof TemplateVariableTypeSchema>;

export const TemplateVariableOptionSchema = z.object({
  label: z.string().trim().min(1).max(80),
  value: z.string().trim().min(1).max(120),
});
export type TemplateVariableOption = z.infer<typeof TemplateVariableOptionSchema>;

/** 模板变量声明（用于向导表单渲染与脚手架替换）。 */
export const TemplateVariableSchema = z
  .object({
    key: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-zA-Z][a-zA-Z0-9_]*$/, '变量 key 必须以字母开头，仅允许字母、数字与下划线'),
    label: z.string().trim().min(1, '变量展示名称不能为空').max(80),
    description: z.string().max(400).optional(),
    type: TemplateVariableTypeSchema.default('string'),
    required: z.boolean().default(false),
    defaultValue: z.union([z.string(), z.boolean(), z.number()]).optional(),
    options: z.array(TemplateVariableOptionSchema).optional(),
    placeholder: z.string().max(200).optional(),
    pattern: z.string().max(256).optional(),
  })
  .superRefine((variable, ctx) => {
    if (variable.type === 'select') {
      if (!variable.options || variable.options.length === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['options'],
          message: `select 类型变量 "${variable.key}" 必须至少提供一个可选项`,
        });
      } else if (
        variable.defaultValue !== undefined &&
        (typeof variable.defaultValue !== 'string' ||
          !variable.options.some((opt) => opt.value === variable.defaultValue))
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['defaultValue'],
          message: `select 类型变量 "${variable.key}" 的默认值必须命中 options 中的 value`,
        });
      }
      return;
    }

    if (variable.defaultValue !== undefined) {
      const actualType = typeof variable.defaultValue;
      if (variable.type === 'string' && actualType !== 'string') {
        ctx.addIssue({
          code: 'custom',
          path: ['defaultValue'],
          message: `string 类型变量 "${variable.key}" 的默认值必须是字符串`,
        });
      } else if (variable.type === 'boolean' && actualType !== 'boolean') {
        ctx.addIssue({
          code: 'custom',
          path: ['defaultValue'],
          message: `boolean 类型变量 "${variable.key}" 的默认值必须是布尔值`,
        });
      } else if (variable.type === 'number' && actualType !== 'number') {
        ctx.addIssue({
          code: 'custom',
          path: ['defaultValue'],
          message: `number 类型变量 "${variable.key}" 的默认值必须是数字`,
        });
      }
    }
  });
export type TemplateVariable = z.infer<typeof TemplateVariableSchema>;

/** 模板依赖与脚本安全声明（选用第三方模板前向用户显式展示）。 */
export const TemplateDependencyDeclarationSchema = z.object({
  dependencies: z.record(z.string(), z.string()).default({}),
  devDependencies: z.record(z.string(), z.string()).default({}),
  scripts: z.record(z.string(), z.string()).default({}),
});
export type TemplateDependencyDeclaration = z.infer<typeof TemplateDependencyDeclarationSchema>;

const DEFAULT_DECLARATIONS: TemplateDependencyDeclaration = {
  dependencies: {},
  devDependencies: {},
  scripts: {},
};

/** 作者信息。 */
export const TemplateAuthorSchema = z.object({
  name: z.string().trim().min(1).max(120),
  url: HttpUrlSchema.optional(),
  email: z.string().email().optional(),
});
export type TemplateAuthor = z.infer<typeof TemplateAuthorSchema>;

/** SHA-256 十六进制校验和。 */
export const Sha256HexSchema = z
  .string()
  .regex(/^[a-fA-F0-9]{64}$/, 'sha256 必须是 64 位十六进制摘要');

/** Git 仓库地址校验（允许 https:// / http:// / ssh:// / git@...）。 */
const GitRepoUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(1024)
  .refine(
    (url) => /^(?:https?:\/\/|ssh:\/\/|git@[a-zA-Z0-9._-]+:)/i.test(url),
    '仅允许 https://、http://、ssh:// 或 git@host:repo 格式的 Git 仓库地址',
  );

/** 模板来源描述符（供 S2 / S9 的 `TemplateSourceResolver` 统一分发解析）。 */
export const TemplateSourceDescriptorSchema = z.discriminatedUnion('sourceType', [
  z.object({
    sourceType: z.literal('builtin'),
    uri: z
      .string()
      .trim()
      .refine(
        (v) => v.startsWith('builtin://') && v.length > 'builtin://'.length,
        '内置模板 URI 必须以 builtin:// 开头',
      ),
  }),
  z.object({
    sourceType: z.literal('upload_zip'),
    archiveId: StudioIdSchema,
    fileName: z.string().trim().min(1).max(256).optional(),
    sha256: Sha256HexSchema.optional(),
    sizeBytes: z.number().int().positive().optional(),
  }),
  z.object({
    sourceType: z.literal('local_project'),
    sourceProjectId: StudioIdSchema.optional(),
    sourcePath: z.string().trim().min(1).max(1024).optional(),
  }),
  z.object({
    sourceType: z.literal('git_repo'),
    repoUrl: GitRepoUrlSchema,
    ref: z.string().trim().min(1).max(128).optional(),
    subdir: RelativeSafePathSchema.optional(),
  }),
  z.object({
    sourceType: z.literal('registry_remote'),
    registryId: StudioIdSchema,
    registryUrl: HttpUrlSchema,
    templateUrl: HttpUrlSchema.optional(),
    sha256: Sha256HexSchema.optional(),
  }),
]);
export type TemplateSourceDescriptor = z.infer<typeof TemplateSourceDescriptorSchema>;

export const TEMPLATE_MANIFEST_SCHEMA_VERSION = 1 as const;

/** 模板清单 Schema（`template.json`）。 */
export const TemplateManifestSchema = z
  .object({
    schemaVersion: z
      .literal(TEMPLATE_MANIFEST_SCHEMA_VERSION)
      .default(TEMPLATE_MANIFEST_SCHEMA_VERSION),
    id: StudioSlugSchema,
    name: z.string().trim().min(1, '模板名称不能为空').max(120),
    description: z.string().max(2000).default(''),
    version: SemverSchema,
    projectType: StudioProjectTypeSchema.default('web'),
    platforms: z.array(StudioPlatformTargetSchema).min(1, '至少声明一个目标平台').default(['web']),
    adapter: StudioAdapterIdSchema,
    previewKind: PreviewKindSchema.default('web'),
    sourceType: TemplateSourceTypeSchema.default('builtin'),
    visibility: TemplateVisibilitySchema.default('public'),
    status: TemplateStatusSchema.default('published'),
    category: z.string().trim().min(1).max(64).optional(),
    tags: z.array(z.string().trim().min(1).max(40)).max(30).default([]),
    author: TemplateAuthorSchema.optional(),
    license: z.string().trim().min(1).max(64).optional(),
    homepage: HttpUrlSchema.optional(),
    previewImage: z.string().trim().min(1).max(1024).optional(),
    supportsDesignPreset: z.boolean().default(true),
    defaultDesignPresetId: StudioSlugSchema.optional(),
    variables: z.array(TemplateVariableSchema).max(50).default([]),
    filesRoot: RelativeSafePathSchema.default('files'),
    ignorePatterns: z.array(z.string().trim().min(1).max(256)).default([]),
    postScaffoldCommands: z.array(z.string().trim().min(1).max(256)).max(20).default([]),
    declarations: TemplateDependencyDeclarationSchema.default(DEFAULT_DECLARATIONS),
    minNodeVersion: z.string().trim().min(1).max(32).optional(),
    daxeConfigTemplate: z.record(z.string(), z.unknown()).optional(),
  })
  .superRefine((manifest, ctx) => {
    const seenKeys = new Set<string>();
    for (let i = 0; i < manifest.variables.length; i++) {
      const variable = manifest.variables[i];
      if (!variable) continue;
      if (seenKeys.has(variable.key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['variables', i, 'key'],
          message: `模板变量存在重复 key：${variable.key}`,
        });
      }
      seenKeys.add(variable.key);
    }
  });
export type TemplateManifest = z.infer<typeof TemplateManifestSchema>;
export type TemplateManifestInput = z.input<typeof TemplateManifestSchema>;

/** 模板版本记录（支持版本历史、回溯与完整性校验）。 */
export const TemplateVersionSchema = z.object({
  id: StudioIdSchema,
  templateId: StudioSlugSchema,
  version: SemverSchema,
  changelog: z.string().max(4000).optional(),
  source: TemplateSourceDescriptorSchema,
  manifest: TemplateManifestSchema,
  sha256: Sha256HexSchema.optional(),
  sizeBytes: z.number().int().min(0).optional(),
  publishedAt: StudioTimestampSchema,
  createdBy: StudioIdSchema.optional(),
});
export type TemplateVersion = z.infer<typeof TemplateVersionSchema>;
export type TemplateVersionInput = z.input<typeof TemplateVersionSchema>;

/** 模板市场索引条目（兼容 Daxe 原生 `registry.json` 与外部 shadcn 风格条目）。 */
export const TemplateRegistryEntrySchema = z
  .object({
    id: StudioSlugSchema,
    name: z.string().trim().min(1, '模板名称不能为空').max(120),
    description: z.string().max(2000).default(''),
    version: SemverSchema.default('1.0.0'),
    projectType: StudioProjectTypeSchema.default('web'),
    platforms: z.array(StudioPlatformTargetSchema).min(1).default(['web']),
    adapter: StudioAdapterIdSchema.default('vite-web'),
    previewKind: PreviewKindSchema.default('web'),
    category: z.string().trim().min(1).max(64).optional(),
    tags: z.array(z.string().trim().min(1).max(40)).max(30).default([]),
    visibility: TemplateVisibilitySchema.default('public'),
    author: z.union([z.string().trim().min(1).max(120), TemplateAuthorSchema]).optional(),
    homepage: HttpUrlSchema.optional(),
    previewImage: z.string().trim().min(1).max(1024).optional(),
    /** 可选下载/清单/Git 来源字段，至少提供一个（外部源同步时用于解析）。 */
    downloadUrl: HttpUrlSchema.optional(),
    manifestUrl: HttpUrlSchema.optional(),
    gitRepo: z
      .object({
        url: GitRepoUrlSchema,
        ref: z.string().trim().min(1).max(128).optional(),
        subdir: RelativeSafePathSchema.optional(),
      })
      .optional(),
    sha256: Sha256HexSchema.optional(),
    updatedAt: StudioTimestampSchema.optional(),
    declarations: TemplateDependencyDeclarationSchema.optional(),
  })
  .superRefine((entry, ctx) => {
    if (!entry.downloadUrl && !entry.manifestUrl && !entry.gitRepo) {
      ctx.addIssue({
        code: 'custom',
        path: ['downloadUrl'],
        message: `市场模板 "${entry.id}" 至少需要提供 downloadUrl、manifestUrl 或 gitRepo 之一`,
      });
    }
  });
export type TemplateRegistryEntry = z.infer<typeof TemplateRegistryEntrySchema>;
export type TemplateRegistryEntryInput = z.input<typeof TemplateRegistryEntrySchema>;

/**
 * 外部模板市场索引（`registry.json`）：
 * - 原生字段使用 `templates[]`；
 * - 兼容外部 shadcn 风格索引使用 `items[]`（解析时自动归一为 `templates[]`）。
 */
const TemplateRegistryIndexCoreSchema = z
  .object({
    $schema: z.string().max(512).optional(),
    schemaVersion: z.literal(1).default(1),
    name: z.string().trim().min(1, '模板市场名称不能为空').max(120),
    homepage: HttpUrlSchema.optional(),
    description: z.string().max(2000).optional(),
    updatedAt: StudioTimestampSchema.optional(),
    templates: z.array(TemplateRegistryEntrySchema),
  })
  .superRefine((index, ctx) => {
    const seenIds = new Set<string>();
    for (let i = 0; i < index.templates.length; i++) {
      const entry = index.templates[i];
      if (!entry) continue;
      if (seenIds.has(entry.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['templates', i, 'id'],
          message: `模板市场索引中存在重复的模板 ID：${entry.id}`,
        });
      }
      seenIds.add(entry.id);
    }
  });

/** 将外部 `items[]` 风格索引归一为 `templates[]` 的预处理函数。 */
function normalizeRegistryIndexInput(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>;
  if (obj['templates'] !== undefined || !Array.isArray(obj['items'])) return raw;

  const normalizedTemplates = obj['items'].map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const entry = item as Record<string, unknown>;
    const rawName = typeof entry['name'] === 'string' ? entry['name'] : undefined;
    const rawTitle = typeof entry['title'] === 'string' ? entry['title'] : undefined;
    return {
      ...entry,
      id: entry['id'] ?? rawName,
      name: rawTitle ?? rawName,
    };
  });

  const rest: Record<string, unknown> = { ...obj, templates: normalizedTemplates };
  delete rest['items'];
  return rest;
}

export const TemplateRegistryIndexSchema = z.preprocess(
  normalizeRegistryIndexInput,
  TemplateRegistryIndexCoreSchema,
);
export type TemplateRegistryIndex = z.output<typeof TemplateRegistryIndexSchema>;
export type TemplateRegistryIndexInput = z.input<typeof TemplateRegistryIndexCoreSchema> & {
  items?: readonly Record<string, unknown>[];
};

/** 模板文件条目（用于纯内存/跨端解析结果，不绑定 Node fs）。 */
export interface ResolvedTemplateFile {
  relativePath: string;
  content: string | Uint8Array;
}

/** `TemplateSourceResolver` 解析上下文。 */
export interface TemplateResolveContext {
  templateId: string;
  version?: string;
  source: TemplateSourceDescriptor;
  signal?: StudioAbortSignal;
}

/** `TemplateSourceResolver` 解析产物。 */
export interface ResolvedTemplateSource {
  manifest: TemplateManifest;
  sourceType: TemplateSourceType;
  /** 若解析器落盘至本地受控目录（如解压后的临时目录），填写目录路径。 */
  rootPath?: string;
  /** 若解析器直接提供内存文件集，填写文件数组。 */
  files?: readonly ResolvedTemplateFile[];
  /** 可选资源清理回调（如清理临时解压目录）。 */
  cleanup?: () => Promise<void>;
}

/**
 * 统一模板源解析器接口（`TemplateSourceResolver`）：
 * - S2 注册 `builtin` 解析器；
 * - S9 增量注册 `upload_zip` / `local_project` / `git_repo` / `registry_remote` 解析器，
 *   脚手架主流程零修改。
 */
export interface TemplateSourceResolver {
  readonly sourceType: TemplateSourceType;
  canResolve(source: TemplateSourceDescriptor): boolean;
  resolve(ctx: TemplateResolveContext): Promise<ResolvedTemplateSource>;
}

/** `TemplateSourceResolver` 注册表（纯内存实现，供 S2/S9 脚手架引擎组合使用）。 */
export class TemplateSourceResolverRegistry {
  private readonly resolvers = new Map<TemplateSourceType, TemplateSourceResolver>();

  register(resolver: TemplateSourceResolver, options: { override?: boolean } = {}): void {
    const parsedType = TemplateSourceTypeSchema.parse(resolver.sourceType);
    if (this.resolvers.has(parsedType) && !options.override) {
      throw new Error(`模板源解析器 "${parsedType}" 已注册，如需覆盖请传入 { override: true }`);
    }
    this.resolvers.set(parsedType, resolver);
  }

  get(sourceType: TemplateSourceType): TemplateSourceResolver | undefined {
    return this.resolvers.get(sourceType);
  }

  has(sourceType: TemplateSourceType): boolean {
    return this.resolvers.has(sourceType);
  }

  listSourceTypes(): TemplateSourceType[] {
    return [...this.resolvers.keys()];
  }

  resolve(ctx: TemplateResolveContext): Promise<ResolvedTemplateSource> {
    const resolver = this.resolvers.get(ctx.source.sourceType);
    if (!resolver || !resolver.canResolve(ctx.source)) {
      throw new Error(`未找到支持模板源类型 "${ctx.source.sourceType}" 的 TemplateSourceResolver`);
    }
    return resolver.resolve(ctx);
  }
}

/** 模板检索查询参数契约（前后端列表筛选与 MCP `studio_list_templates` 共用）。 */
export const TemplateQuerySchema = z.object({
  projectType: StudioProjectTypeSchema.optional(),
  sourceType: TemplateSourceTypeSchema.optional(),
  visibility: TemplateVisibilitySchema.optional(),
  tag: z.string().trim().min(1).max(40).optional(),
  q: z.string().trim().max(120).optional(),
  sort: z.enum(['popular', 'recent', 'name']).default('popular'),
  limit: z.number().int().min(1).max(100).default(50),
  cursor: z.string().optional(),
});
export type TemplateQuery = z.infer<typeof TemplateQuerySchema>;

export interface TemplateSummary {
  id: string;
  name: string;
  description: string;
  version: string;
  projectType: StudioProjectType;
  sourceType: TemplateSourceType;
  visibility: TemplateVisibility;
  tags: readonly string[];
}
