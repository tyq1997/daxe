import { z } from 'zod';
import {
  DesignPresetCategorySchema,
  PackageManagerSchema,
  StudioIdSchema,
  StudioProjectTypeSchema,
  StudioSlugSchema,
  TemplateSourceDescriptorSchema,
  TemplateSourceTypeSchema,
  TemplateVisibilitySchema,
} from '@daex/studio-core';

export type StudioScaffolderErrorCode =
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'FORBIDDEN'
  | 'PATH_UNSAFE'
  | 'ENV_MISSING'
  | 'EXEC_FAILED';

const STATUS_BY_CODE: Readonly<Record<StudioScaffolderErrorCode, number>> = {
  VALIDATION_ERROR: 400,
  NOT_FOUND: 404,
  CONFLICT: 409,
  FORBIDDEN: 403,
  PATH_UNSAFE: 400,
  ENV_MISSING: 422,
  EXEC_FAILED: 500,
};

/** 脚手架与导入探测引擎结构化错误。 */
export class StudioScaffolderError extends Error {
  readonly code: StudioScaffolderErrorCode;
  readonly statusCode: number;
  readonly details?: unknown;

  constructor(code: StudioScaffolderErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'StudioScaffolderError';
    this.code = code;
    this.statusCode = STATUS_BY_CODE[code];
    this.details = details;
  }
}

export const TemplateListQuerySchema = z.object({
  projectType: StudioProjectTypeSchema.optional(),
  sourceType: TemplateSourceTypeSchema.optional(),
  visibility: TemplateVisibilitySchema.optional(),
  tag: z.string().trim().min(1).max(40).optional(),
  q: z.string().trim().max(120).optional(),
  sort: z.enum(['popular', 'recent', 'name']).default('popular'),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().optional(),
});
export type TemplateListQuery = z.infer<typeof TemplateListQuerySchema>;

export const DesignPresetListQuerySchema = z.object({
  category: DesignPresetCategorySchema.optional(),
  themeMode: z.enum(['light', 'dark', 'both']).optional(),
  q: z.string().trim().max(120).optional(),
});
export type DesignPresetListQuery = z.infer<typeof DesignPresetListQuerySchema>;

export const EnvCheckBodySchema = z
  .object({
    minNodeVersion: z.string().trim().min(1).max(32).optional(),
    preferredPackageManager: PackageManagerSchema.optional(),
  })
  .strict();
export type EnvCheckBody = z.infer<typeof EnvCheckBodySchema>;

export const TemplateVariableInputValueSchema = z.union([
  z.string().max(10_000),
  z.boolean(),
  z.number().finite(),
]);

export const ScaffoldFromTemplateBodySchema = z
  .object({
    projectName: z.string().trim().min(1, 'projectName 不能为空').max(120),
    projectSlug: StudioSlugSchema.optional(),
    targetDir: z.string().trim().min(1, 'targetDir 不能为空').max(1024),
    templateId: StudioSlugSchema.optional(),
    source: TemplateSourceDescriptorSchema.optional(),
    version: z.string().trim().min(1).max(64).optional(),
    /** `undefined` 使用模板默认预设；`null` 显式不套用；字符串指定预设 ID。 */
    designPresetId: StudioSlugSchema.nullable().optional(),
    /** 可选：直接提供 DESIGN.md Markdown，覆盖模板/预设生成的默认视觉规范。 */
    designMarkdown: z.string().trim().min(1, 'designMarkdown 不能为空').max(100_000).optional(),
    variables: z.record(z.string().min(1).max(64), TemplateVariableInputValueSchema).default({}),
    packageManager: PackageManagerSchema.optional(),
    allowNonEmpty: z.boolean().default(false),
    /** 若目标目录已存在且非空，自动按项目名新建子文件夹（重名时自动追加 -2/-3 序号），绝不覆盖已有文件。 */
    autoResolveTargetDir: z.boolean().optional(),
    checkEnv: z.boolean().default(true),
    initGit: z.boolean().default(true),
    installDeps: z.boolean().default(false),
    asyncInstall: z.boolean().default(false),
    taskId: z.string().trim().min(8).max(128).optional(),
    daxeProjectId: StudioIdSchema.optional(),
    createDaxeProject: z.boolean().default(false),
    teamId: StudioIdSchema.optional(),
    description: z.string().max(2000).optional(),
    writeProjectMemory: z.boolean().default(true),
  })
  .strict()
  .superRefine((body, ctx) => {
    if (!body.templateId && !body.source) {
      ctx.addIssue({
        code: 'custom',
        path: ['templateId'],
        message: '必须提供 templateId 或 source 之一',
      });
    }
    if (body.daxeProjectId && body.createDaxeProject) {
      ctx.addIssue({
        code: 'custom',
        path: ['createDaxeProject'],
        message: 'daxeProjectId 与 createDaxeProject 不能同时使用',
      });
    }
  });
export type ScaffoldFromTemplateBody = z.infer<typeof ScaffoldFromTemplateBodySchema>;
export type ScaffoldFromTemplateInput = z.input<typeof ScaffoldFromTemplateBodySchema>;

export const ImportLocalProjectBodySchema = z
  .object({
    dirPath: z.string().trim().min(1, 'dirPath 不能为空').max(1024),
    name: z.string().trim().min(1).max(120).optional(),
    slug: StudioSlugSchema.optional(),
    defaultRoute: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .refine((v) => v.startsWith('/'), 'defaultRoute 必须以 / 开头')
      .optional(),
    dryRun: z.boolean().default(false),
    overwriteConfig: z.boolean().default(false),
    designPresetId: StudioSlugSchema.nullable().optional(),
    createDesignFile: z.boolean().default(true),
    createRulesFile: z.boolean().default(true),
    daxeProjectId: StudioIdSchema.optional(),
    createDaxeProject: z.boolean().default(false),
    teamId: StudioIdSchema.optional(),
    writeProjectMemory: z.boolean().default(true),
  })
  .strict()
  .superRefine((body, ctx) => {
    if (body.daxeProjectId && body.createDaxeProject) {
      ctx.addIssue({
        code: 'custom',
        path: ['createDaxeProject'],
        message: 'daxeProjectId 与 createDaxeProject 不能同时使用',
      });
    }
  });
export type ImportLocalProjectBody = z.infer<typeof ImportLocalProjectBodySchema>;
export type ImportLocalProjectInput = z.input<typeof ImportLocalProjectBodySchema>;
