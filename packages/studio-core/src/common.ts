import { z } from 'zod';

/** Daxe Studio 支持的顶层项目类型（Web 首发，其余类型协议层完整预留）。 */
export const STUDIO_PROJECT_TYPES = ['web', 'app', 'game', 'server', 'ai', 'custom'] as const;
export const StudioProjectTypeSchema = z.enum(STUDIO_PROJECT_TYPES);
export type StudioProjectType = z.infer<typeof StudioProjectTypeSchema>;

/** 预览承载面类型：按目标能力分发 PreviewSurface 渲染实现。 */
export const PREVIEW_KINDS = ['web', 'device-stream', 'window-capture', 'api-console'] as const;
export const PreviewKindSchema = z.enum(PREVIEW_KINDS);
export type PreviewKind = z.infer<typeof PreviewKindSchema>;

/** 平台目标类型：用于 `.daxe/project.yaml` 的 `platforms[]` 与模板清单。 */
export const STUDIO_PLATFORM_TARGETS = [
  'web',
  'desktop',
  'ios',
  'android',
  'miniapp',
  'windows',
  'macos',
  'linux',
  'server',
  'ai',
  'custom',
] as const;
export const StudioPlatformTargetSchema = z.enum(STUDIO_PLATFORM_TARGETS);
export type StudioPlatformTarget = z.infer<typeof StudioPlatformTargetSchema>;

/** 包管理器类型。 */
export const PACKAGE_MANAGERS = ['pnpm', 'npm', 'yarn', 'bun', 'none', 'custom'] as const;
export const PackageManagerSchema = z.enum(PACKAGE_MANAGERS);
export type PackageManager = z.infer<typeof PackageManagerSchema>;

/** 通用标识（不强制 UUID，兼容可读 ID）。 */
export const StudioIdSchema = z.string().trim().min(1, '标识不能为空').max(128);
export type StudioId = z.infer<typeof StudioIdSchema>;

/** 规范化 slug（模板 ID、项目 slug、视觉风格 ID）。 */
export const StudioSlugSchema = z
  .string()
  .min(1, 'slug 不能为空')
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'slug 仅允许小写字母、数字和单个连字符');
export type StudioSlug = z.infer<typeof StudioSlugSchema>;

/** 服务/平台/适配器标识符（允许字母、数字、点、下划线与连字符）。 */
export const StudioIdentifierSchema = z
  .string()
  .min(1, '标识符不能为空')
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]*$/, '标识符必须以小写字母或数字开头，仅允许小写字母、数字、.、_、-');
export type StudioIdentifier = z.infer<typeof StudioIdentifierSchema>;

/** 适配器标识（如 vite-web、generic-web、flutter-app 等）。 */
export const StudioAdapterIdSchema = StudioIdentifierSchema;
export type StudioAdapterId = z.infer<typeof StudioAdapterIdSchema>;

/** 语义化版本号（SemVer）。 */
export const SemverSchema = z
  .string()
  .regex(
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/,
    '版本号必须符合 SemVer 规范（如 1.0.0）',
  );
export type Semver = z.infer<typeof SemverSchema>;

/** ISO-8601 时间戳（含时区）。 */
export const StudioTimestampSchema = z.string().datetime({ offset: true });
export type StudioTimestamp = z.infer<typeof StudioTimestampSchema>;

/** 密钥引用前缀：`.daxe/project.yaml` 严禁落明文密钥，仅允许 `secret://` 引用。 */
export const SECRET_REF_PREFIX = 'secret://' as const;

export type SecretRef = `${typeof SECRET_REF_PREFIX}${string}`;

const SECRET_REF_RE = /^secret:\/\/[a-zA-Z0-9][a-zA-Z0-9._/-]*$/;

/** 判断值是否为合法的 `secret://` 密钥引用。 */
export function isSecretRef(value: unknown): value is SecretRef {
  if (typeof value !== 'string') return false;
  if (!SECRET_REF_RE.test(value)) return false;
  const pathPart = value.slice(SECRET_REF_PREFIX.length);
  if (pathPart.endsWith('/') || pathPart.includes('//')) return false;
  return !pathPart.split('/').some((segment) => segment === '.' || segment === '..');
}

export const SecretRefSchema: z.ZodType<SecretRef> = z
  .string()
  .min(SECRET_REF_PREFIX.length + 1, '密钥引用不能为空')
  .max(256)
  .refine(
    (val): val is SecretRef => isSecretRef(val),
    '严禁落明文密钥，仅允许合法的 secret:// 引用（不得包含 .. 或空白字符）',
  );

/** 与浏览器及 Node.js 原生 `AbortSignal` 结构兼容的跨端取消信号契约（避免引入 DOM 或 Node 类型依赖）。 */
export interface StudioAbortSignal {
  readonly aborted: boolean;
  readonly reason?: unknown;
  addEventListener?(type: 'abort', listener: () => void, options?: { once?: boolean }): void;
  removeEventListener?(type: 'abort', listener: () => void): void;
}

/** 环境变量名（大写字母、数字、下划线）。 */
export const EnvVarNameSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Z_][A-Z0-9_]*$/, '环境变量名必须为大写字母、数字或下划线（如 VITE_API_URL）');
export type EnvVarName = z.infer<typeof EnvVarNameSchema>;

/** 校验路径是否为受限的安全相对路径（禁止绝对路径、盘符、UNC、路径穿越 `..` 与控制字符）。 */
export function isSafeRelativePath(value: string): boolean {
  if (!value || value.length > 512) return false;
  // 禁止控制字符与 NUL
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  const normalized = value.replace(/\\/g, '/');
  if (normalized.startsWith('/')) return false;
  if (/^[a-zA-Z]:/.test(normalized)) return false;
  if (normalized === '.') return true;
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '..')) return false;
  return true;
}

export const RelativeSafePathSchema = z
  .string()
  .trim()
  .min(1, '路径不能为空')
  .max(512)
  .refine(
    (val) => isSafeRelativePath(val),
    '仅允许项目根目录内的安全相对路径，禁止绝对路径或 .. 穿越',
  );
export type RelativeSafePath = z.infer<typeof RelativeSafePathSchema>;

/** 合法 HTTP/HTTPS URL 校验（用于市场源、仓库、首页等外部链接）。 */
export const HttpUrlSchema = z
  .string()
  .url('必须是合法 URL')
  .refine((url) => /^https?:\/\//i.test(url), '仅允许 http:// 或 https:// 协议');
export type HttpUrl = z.infer<typeof HttpUrlSchema>;
