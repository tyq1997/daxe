import { z } from 'zod';
import {
  DESIGN_PRESET_CATEGORIES,
  DesignPresetPaletteSchema,
  DesignPresetTypographySchema,
  HttpUrlSchema,
  StudioIdSchema,
  StudioProjectTypeSchema,
  StudioSlugSchema,
  TemplateSourceDescriptorSchema,
  TemplateSourceTypeSchema,
  TemplateVisibilitySchema,
} from '@daex/studio-core';

export type StudioTemplateErrorCode =
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'FORBIDDEN'
  | 'PATH_UNSAFE'
  | 'ARCHIVE_TOO_LARGE'
  | 'INVALID_ARCHIVE'
  | 'UPSTREAM_ERROR';

const STATUS_BY_CODE: Readonly<Record<StudioTemplateErrorCode, number>> = {
  VALIDATION_ERROR: 400,
  NOT_FOUND: 404,
  CONFLICT: 409,
  FORBIDDEN: 403,
  PATH_UNSAFE: 400,
  ARCHIVE_TOO_LARGE: 413,
  INVALID_ARCHIVE: 400,
  UPSTREAM_ERROR: 502,
};

export class StudioTemplateError extends Error {
  readonly code: StudioTemplateErrorCode;
  readonly statusCode: number;
  readonly details?: unknown;

  constructor(code: StudioTemplateErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'StudioTemplateError';
    this.code = code;
    this.statusCode = STATUS_BY_CODE[code];
    this.details = details;
  }
}

const GitRepoUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(1024)
  .refine(
    (url) => /^(?:https?:\/\/|ssh:\/\/|git@[a-zA-Z0-9._-]+:)/i.test(url),
    '仅允许 https://、http://、ssh:// 或 git@host:repo 格式的 Git 仓库地址',
  );

/** 所有新增方式的共享元数据字段。 */
const sharedMetaFields = {
  id: StudioSlugSchema.optional(),
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(2000).optional(),
  version: z.string().trim().min(1).max(64).optional(),
  projectType: StudioProjectTypeSchema.optional(),
  visibility: TemplateVisibilitySchema.optional(),
  teamId: StudioIdSchema.optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(30).optional(),
  category: z.string().trim().min(1).max(64).optional(),
  changelog: z.string().max(4000).optional(),
};

export const TemplateUploadBodySchema = z
  .object({
    fileName: z.string().trim().min(1).max(256).optional(),
    contentBase64: z.string().min(1, 'contentBase64 不能为空').max(20 * 1024 * 1024),
    ...sharedMetaFields,
  })
  .strict();
export type TemplateUploadBody = z.infer<typeof TemplateUploadBodySchema>;

export const TemplateUploadQuerySchema = z.object({
  fileName: z.string().trim().min(1).max(256).optional(),
  id: StudioSlugSchema.optional(),
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(2000).optional(),
  version: z.string().trim().min(1).max(64).optional(),
  projectType: StudioProjectTypeSchema.optional(),
  visibility: TemplateVisibilitySchema.optional(),
  teamId: StudioIdSchema.optional(),
  category: z.string().trim().min(1).max(64).optional(),
  tags: z.union([z.string().max(900), z.array(z.string().max(40)).max(30)]).optional(),
  changelog: z.string().max(4000).optional(),
});
export type TemplateUploadQuery = z.infer<typeof TemplateUploadQuerySchema>;

export const TemplateFromProjectBodySchema = z
  .object({
    sourceProjectId: StudioIdSchema.optional(),
    sourcePath: z.string().trim().min(1).max(1024).optional(),
    /** 兼容别名：调用方也可以直接传 studio projectId / 本地目录路径字段。 */
    projectId: StudioIdSchema.optional(),
    studioProjectId: StudioIdSchema.optional(),
    dirPath: z.string().trim().min(1).max(1024).optional(),
    path: z.string().trim().min(1).max(1024).optional(),
    ...sharedMetaFields,
  })
  .strict()
  .superRefine((body, ctx) => {
    if (
      !body.sourceProjectId &&
      !body.studioProjectId &&
      !body.projectId &&
      !body.sourcePath &&
      !body.dirPath &&
      !body.path
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['sourceProjectId'],
        message: '必须提供 sourceProjectId 或 sourcePath 之一',
      });
    }
  });
export type TemplateFromProjectBody = z.infer<typeof TemplateFromProjectBodySchema>;

export const TemplateFromGitBodySchema = z
  .object({
    repoUrl: GitRepoUrlSchema.optional(),
    /** 兼容别名：url / branch / tag / dir。 */
    url: GitRepoUrlSchema.optional(),
    ref: z.string().trim().min(1).max(128).optional(),
    branch: z.string().trim().min(1).max(128).optional(),
    tag: z.string().trim().min(1).max(128).optional(),
    subdir: z
      .string()
      .trim()
      .min(1)
      .max(512)
      .refine(
        (value) => !value.startsWith('/') && !/^[a-zA-Z]:/.test(value) && !value.split(/[\\/]/).includes('..'),
        'subdir 必须是仓库内的安全相对路径',
      )
      .optional(),
    dir: z
      .string()
      .trim()
      .min(1)
      .max(512)
      .refine(
        (value) => !value.startsWith('/') && !/^[a-zA-Z]:/.test(value) && !value.split(/[\\/]/).includes('..'),
        'dir 必须是仓库内的安全相对路径',
      )
      .optional(),
    ...sharedMetaFields,
  })
  .strict()
  .superRefine((body, ctx) => {
    if (!body.repoUrl && !body.url) {
      ctx.addIssue({
        code: 'custom',
        path: ['repoUrl'],
        message: '必须提供 repoUrl（或别名 url）',
      });
    }
  });
export type TemplateFromGitBody = z.infer<typeof TemplateFromGitBodySchema>;

export const TemplatePatchBodySchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().max(2000).optional(),
    visibility: TemplateVisibilitySchema.optional(),
    status: z.enum(['draft', 'published', 'archived', 'disabled']).optional(),
    category: z.string().trim().min(1).max(64).nullable().optional(),
    tags: z.array(z.string().trim().min(1).max(40)).max(30).optional(),
    teamId: StudioIdSchema.nullable().optional(),
    projectType: StudioProjectTypeSchema.optional(),
  })
  .strict();
export type TemplatePatchBody = z.infer<typeof TemplatePatchBodySchema>;

export const TemplateVersionBodySchema = z
  .object({
    version: z.string().trim().min(1).max(64).optional(),
    changelog: z.string().max(4000).optional(),
    fileName: z.string().trim().min(1).max(256).optional(),
    contentBase64: z.string().min(1).max(20 * 1024 * 1024).optional(),
    source: TemplateSourceDescriptorSchema.optional(),
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().max(2000).optional(),
    tags: z.array(z.string().trim().min(1).max(40)).max(30).optional(),
    category: z.string().trim().min(1).max(64).optional(),
  })
  .strict()
  .superRefine((body, ctx) => {
    if (!body.contentBase64 && !body.source) {
      ctx.addIssue({
        code: 'custom',
        path: ['contentBase64'],
        message: '必须提供 contentBase64（新 ZIP）或 source（模板源描述符）之一',
      });
    }
  });
export type TemplateVersionBody = z.infer<typeof TemplateVersionBodySchema>;

export const TemplateListQuerySchema = z.object({
  projectType: StudioProjectTypeSchema.optional(),
  sourceType: TemplateSourceTypeSchema.optional(),
  visibility: TemplateVisibilitySchema.optional(),
  tag: z.string().trim().min(1).max(40).optional(),
  q: z.string().trim().max(120).optional(),
  sort: z.enum(['popular', 'recent', 'name']).default('popular'),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().optional(),
  /** `mine=1` 时仅返回当前用户自己的模板；`manage=1` 包含本人可见的草稿/归档模板。 */
  mine: z.union([z.string(), z.boolean()]).optional(),
  status: z.enum(['draft', 'published', 'archived', 'disabled']).optional(),
});
export type TemplateListQueryInput = z.infer<typeof TemplateListQuerySchema>;

export const RegistryCreateBodySchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    url: HttpUrlSchema,
    description: z.string().max(1000).optional(),
    homepage: HttpUrlSchema.optional(),
    visibility: TemplateVisibilitySchema.optional(),
    teamId: StudioIdSchema.optional(),
  })
  .strict();
export type RegistryCreateBody = z.infer<typeof RegistryCreateBodySchema>;

export const DesignPresetColorSchema = z.string().trim().min(1).max(128);

export const DesignPresetCreateBodySchema = z
  .object({
    id: StudioSlugSchema.optional(),
    name: z.string().trim().min(1, 'name 不能为空').max(120),
    description: z.string().max(1000).optional(),
    category: z.enum(DESIGN_PRESET_CATEGORIES).optional(),
    tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
    themeMode: z.enum(['light', 'dark', 'both']).optional(),
    visibility: TemplateVisibilitySchema.optional(),
    teamId: StudioIdSchema.optional(),
    palette: z
      .object({
        background: DesignPresetColorSchema,
        foreground: DesignPresetColorSchema,
        primary: DesignPresetColorSchema,
        primaryForeground: DesignPresetColorSchema.optional(),
        secondary: DesignPresetColorSchema.optional(),
        muted: DesignPresetColorSchema.optional(),
        accent: DesignPresetColorSchema.optional(),
        border: DesignPresetColorSchema.optional(),
        destructive: DesignPresetColorSchema.optional(),
      })
      .optional(),
    typography: z
      .object({
        fontSans: DesignPresetColorSchema,
        fontMono: DesignPresetColorSchema.optional(),
        fontDisplay: DesignPresetColorSchema.optional(),
        baseSizePx: z.number().finite().min(10).max(24).optional(),
        radius: DesignPresetColorSchema.optional(),
      })
      .optional(),
    previewSwatches: z.array(DesignPresetColorSchema).max(12).optional(),
    author: z.string().trim().min(1).max(120).optional(),
    tailwindThemeCss: z.string().max(32_000).optional(),
    designMarkdown: z.string().trim().min(1, 'designMarkdown 不能为空').max(100_000),
  })
  .strict();
export type DesignPresetCreateBody = z.infer<typeof DesignPresetCreateBodySchema>;

export const DesignPresetUploadQuerySchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(1000).optional(),
  category: z.enum(DESIGN_PRESET_CATEGORIES).optional(),
  themeMode: z.enum(['light', 'dark', 'both']).optional(),
  visibility: TemplateVisibilitySchema.optional(),
  teamId: StudioIdSchema.optional(),
  tags: z.string().max(400).optional(),
  fileName: z.string().trim().min(1).max(256).optional(),
});

export const StudioTemplateIdParamSchema = z.string().trim().min(1).max(128);

export { DesignPresetPaletteSchema, DesignPresetTypographySchema };
