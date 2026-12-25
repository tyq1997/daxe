import {
  StudioSlugSchema,
  type ResolvedTemplateSource,
  type TemplateResolveContext,
  type TemplateSourceDescriptor,
  type TemplateSourceResolver,
} from '@daex/studio-core';
import { getBuiltinTemplate, readBuiltinTemplateFiles } from './loader.ts';

export const BUILTIN_URI_PREFIX = 'builtin://' as const;

/** 解析并校验 `builtin://<slug>` URI，防止路径穿越或非法标识。 */
export function parseBuiltinTemplateUri(uri: string): string {
  const trimmed = uri.trim();
  if (!trimmed.startsWith(BUILTIN_URI_PREFIX)) {
    throw new Error(`非法内置模板 URI（必须以 ${BUILTIN_URI_PREFIX} 开头）：${uri}`);
  }
  const slug = trimmed.slice(BUILTIN_URI_PREFIX.length);
  if (slug.includes('/') || slug.includes('\\') || slug.includes('..')) {
    throw new Error(`内置模板 URI 包含非法路径片段：${uri}`);
  }
  const parsed = StudioSlugSchema.safeParse(slug);
  if (!parsed.success) {
    throw new Error(`内置模板 URI 标识不合法：${uri}`);
  }
  return parsed.data;
}

/** 创建官方内置模板解析器（`builtin://`），注册至 `TemplateSourceResolverRegistry` 使用。 */
export function createBuiltinTemplateResolver(): TemplateSourceResolver {
  return {
    sourceType: 'builtin',
    canResolve(source: TemplateSourceDescriptor): boolean {
      return source.sourceType === 'builtin' && source.uri.startsWith(BUILTIN_URI_PREFIX);
    },
    async resolve(ctx: TemplateResolveContext): Promise<ResolvedTemplateSource> {
      if (ctx.source.sourceType !== 'builtin') {
        throw new Error(`builtin 解析器不支持来源类型：${ctx.source.sourceType}`);
      }
      const templateId = parseBuiltinTemplateUri(ctx.source.uri);
      const record = getBuiltinTemplate(templateId);
      if (!record) {
        throw new Error(`未找到官方内置模板：${templateId}`);
      }
      if (ctx.version && record.manifest.version !== ctx.version) {
        throw new Error(
          `官方内置模板 "${templateId}" 当前版本为 ${record.manifest.version}，不匹配请求版本 ${ctx.version}`,
        );
      }
      const files = readBuiltinTemplateFiles(templateId);
      return {
        manifest: record.manifest,
        sourceType: 'builtin',
        rootPath: record.filesDir,
        files,
      };
    },
  };
}
