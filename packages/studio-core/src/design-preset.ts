import { z } from 'zod';
import { SemverSchema, StudioIdSchema, StudioSlugSchema, StudioTimestampSchema } from './common.ts';
import { TemplateVisibilitySchema } from './templates.ts';

/** 视觉风格预设分类。 */
export const DESIGN_PRESET_CATEGORIES = [
  'minimal',
  'saas',
  'enterprise',
  'dark-tech',
  'editorial',
  'creative',
  'custom',
] as const;
export const DesignPresetCategorySchema = z.enum(DESIGN_PRESET_CATEGORIES);
export type DesignPresetCategory = z.infer<typeof DesignPresetCategorySchema>;

/** 颜色值校验（支持 hex / rgb / hsl / oklch / CSS var 等合法色值表达式）。 */
const CssColorTokenSchema = z.string().trim().min(1, '颜色值不能为空').max(128);

/** 视觉风格核心调色板。 */
export const DesignPresetPaletteSchema = z.object({
  background: CssColorTokenSchema,
  foreground: CssColorTokenSchema,
  primary: CssColorTokenSchema,
  primaryForeground: CssColorTokenSchema.optional(),
  secondary: CssColorTokenSchema.optional(),
  muted: CssColorTokenSchema.optional(),
  accent: CssColorTokenSchema.optional(),
  border: CssColorTokenSchema.optional(),
  destructive: CssColorTokenSchema.optional(),
});
export type DesignPresetPalette = z.infer<typeof DesignPresetPaletteSchema>;

/** 排版与圆角规范。 */
export const DesignPresetTypographySchema = z.object({
  fontSans: z.string().trim().min(1).max(256),
  fontMono: z.string().trim().min(1).max(256).optional(),
  fontDisplay: z.string().trim().min(1).max(256).optional(),
  baseSizePx: z.number().finite().min(10).max(24).default(14),
  radius: z.string().trim().min(1).max(32).default('0.5rem'),
});
export type DesignPresetTypography = z.infer<typeof DesignPresetTypographySchema>;

/**
 * `DESIGN.md` 视觉风格预设（借鉴 awesome-design-md + tweakcn）：
 * 支持官方内置、用户自定义上传与团队共享，并携带可选 Tailwind v4 `@theme` 变量片段。
 */
export const DesignPresetSchema = z.object({
  id: StudioSlugSchema,
  name: z.string().trim().min(1, '视觉风格名称不能为空').max(120),
  description: z.string().max(1000).default(''),
  category: DesignPresetCategorySchema.default('custom'),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  themeMode: z.enum(['light', 'dark', 'both']).default('both'),
  sourceType: z.enum(['builtin', 'custom', 'registry_remote']).default('builtin'),
  visibility: TemplateVisibilitySchema.default('public'),
  palette: DesignPresetPaletteSchema,
  typography: DesignPresetTypographySchema,
  /** 配套 Tailwind v4 `@theme` CSS 片段（可选，供脚手架自动注入）。 */
  tailwindThemeCss: z.string().max(32_000).optional(),
  /** 完整 `.daxe/DESIGN.md` 文本内容（供 AI 编码与视觉审查直接遵循）。 */
  designMarkdown: z.string().trim().min(1, 'designMarkdown 不能为空').max(100_000),
  /** 预览色卡数组（用于向导与市场卡片色点展示）。 */
  previewSwatches: z.array(CssColorTokenSchema).max(12).default([]),
  author: z.string().trim().min(1).max(120).optional(),
  version: SemverSchema.default('1.0.0'),
  ownerId: StudioIdSchema.optional(),
  teamId: StudioIdSchema.optional(),
  createdAt: StudioTimestampSchema.optional(),
  updatedAt: StudioTimestampSchema.optional(),
});
export type DesignPreset = z.infer<typeof DesignPresetSchema>;
export type DesignPresetInput = z.input<typeof DesignPresetSchema>;
