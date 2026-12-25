import {
  TemplateManifestSchema,
  type TemplateDependencyDeclaration,
  type TemplateManifest,
  type TemplateSourceType,
  type StudioProjectType,
  type TemplateVariable,
  type TemplateVisibility,
} from '@daex/studio-core';
import { TemplateArchiveError } from './security.ts';

const BUILTIN_VARIABLE_KEYS = new Set([
  'projectName',
  'projectSlug',
  'projectTitle',
  'projectDescription',
  'packageManager',
  'designPresetId',
  'year',
]);

const BINARY_EXTENSIONS_RE =
  /\.(?:png|jpe?g|gif|webp|ico|bmp|avif|woff2?|ttf|otf|eot|pdf|zip|gz|tar|wasm|mp3|mp4|webm|ogg)$/i;

function parsePackageJson(files: Map<string, Buffer>, prefix = ''): Record<string, unknown> | null {
  const raw = files.get(`${prefix}package.json`);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw.toString('utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function stringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item === 'string') out[key] = item;
  }
  return out;
}

function declarationsFromPackageJson(pkg: Record<string, unknown> | null): TemplateDependencyDeclaration {
  return {
    dependencies: stringRecord(pkg?.['dependencies']),
    devDependencies: stringRecord(pkg?.['devDependencies']),
    scripts: stringRecord(pkg?.['scripts']),
  };
}

function detectAdapter(files: Map<string, Buffer>, pkg: Record<string, unknown> | null): string {
  const deps = { ...stringRecord(pkg?.['dependencies']), ...stringRecord(pkg?.['devDependencies']) };
  const hasViteConfig = [...files.keys()].some((path) =>
    /(?:^|\/)vite\.config\.(?:[cm]?[jt]s)$/i.test(path),
  );
  if (deps['vite'] || hasViteConfig) return 'vite-web';
  if (files.has('index.html')) return 'generic-web';
  return 'vite-web';
}

function scanTemplateVariables(files: Map<string, Buffer>): TemplateVariable[] {
  const found = new Set<string>();
  const tokenRe = /\{\{\s*(?:#if\s+)?\{?([a-zA-Z][a-zA-Z0-9_]*)\}?\s*\}\}/g;
  for (const [path, content] of files) {
    if (BINARY_EXTENSIONS_RE.test(path) || content.length > 512 * 1024) continue;
    const text = content.toString('utf8');
    if (!text.includes('{{')) continue;
    for (const match of text.matchAll(tokenRe)) {
      const key = match[1];
      if (!key || BUILTIN_VARIABLE_KEYS.has(key)) continue;
      found.add(key);
      if (found.size >= 20) break;
    }
    if (found.size >= 20) break;
  }
  return [...found]
    .sort()
    .map((key) => ({
      key,
      label: key,
      type: 'string' as const,
      required: false,
    }));
}

export interface BuildManifestOptions {
  id: string;
  name?: string;
  description?: string;
  version?: string;
  projectType?: StudioProjectType;
  visibility?: TemplateVisibility;
  sourceType: TemplateSourceType;
  tags?: readonly string[];
  category?: string;
  defaultDesignPresetId?: string;
}

export interface BuiltTemplateManifest {
  manifest: TemplateManifest;
  /** 实际模板内容文件（已剔除 template.json 与 filesRoot 包装目录）。 */
  templateFiles: Map<string, Buffer>;
  hasManifestFile: boolean;
}

/**
 * 依据上传文件自动生成/校正 `template.json`：
 * - ZIP 中存在合法 template.json 时以其为基础（强制覆盖 id / sourceType / visibility 等受控字段）；
 * - 缺失时从 package.json、vite 配置与文件布局自动探测生成清单。
 */
export function buildTemplateManifestFromFiles(
  files: Map<string, Buffer>,
  opts: BuildManifestOptions,
): BuiltTemplateManifest {
  let rawManifest: Record<string, unknown> | null = null;
  let hasManifestFile = false;
  const manifestBuffer = files.get('template.json');
  if (manifestBuffer) {
    hasManifestFile = true;
    try {
      const parsed = JSON.parse(manifestBuffer.toString('utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('template.json 顶层必须为对象');
      }
      rawManifest = parsed as Record<string, unknown>;
    } catch (error) {
      throw new TemplateArchiveError(
        'INVALID_ARCHIVE',
        `template.json 解析失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  let declaredFilesRoot =
    typeof rawManifest?.['filesRoot'] === 'string' ? rawManifest['filesRoot'].trim() : undefined;
  let templateFiles = new Map<string, Buffer>();
  if (declaredFilesRoot && declaredFilesRoot !== '.') {
    const prefix = declaredFilesRoot.replace(/\\/g, '/').replace(/\/+$/, '');
    const hasPrefixed = [...files.keys()].some(
      (path) => path.startsWith(`${prefix}/`) && path !== 'template.json',
    );
    if (hasPrefixed) {
      for (const [path, content] of files) {
        if (path === 'template.json') continue;
        if (path.startsWith(`${prefix}/`)) {
          templateFiles.set(path.slice(prefix.length + 1), content);
        } else if (path === prefix) {
          // 忽略同名文件
        }
      }
    } else {
      // 声明了 filesRoot 但压缩包中文件就在根目录：自动回退为根目录模式
      declaredFilesRoot = '.';
    }
  }
  if (!declaredFilesRoot || declaredFilesRoot === '.' || templateFiles.size === 0) {
    if (!declaredFilesRoot || declaredFilesRoot === '.') {
      templateFiles = new Map();
      for (const [path, content] of files) {
        if (path === 'template.json') continue;
        templateFiles.set(path, content);
      }
      declaredFilesRoot = '.';
    } else if (templateFiles.size === 0) {
      throw new TemplateArchiveError(
        'INVALID_ARCHIVE',
        `template.json 声明的 filesRoot "${declaredFilesRoot}" 在压缩包中不存在`,
      );
    }
  }

  const rootPkg = parsePackageJson(files);
  const filesRootPrefix = declaredFilesRoot === '.' ? '' : `${declaredFilesRoot}/`;
  const filesPkg = parsePackageJson(files, filesRootPrefix) ?? rootPkg;
  const pkg = filesPkg ?? rootPkg;

  const rawDeclarations =
    rawManifest?.['declarations'] && typeof rawManifest['declarations'] === 'object'
      ? (rawManifest['declarations'] as Record<string, unknown>)
      : null;
  const fromPkg = declarationsFromPackageJson(pkg);
  const declarations: TemplateDependencyDeclaration = {
    dependencies:
      rawDeclarations && rawDeclarations['dependencies'] !== undefined
        ? stringRecord(rawDeclarations['dependencies'])
        : fromPkg.dependencies,
    devDependencies:
      rawDeclarations && rawDeclarations['devDependencies'] !== undefined
        ? stringRecord(rawDeclarations['devDependencies'])
        : fromPkg.devDependencies,
    scripts:
      rawDeclarations && rawDeclarations['scripts'] !== undefined
        ? stringRecord(rawDeclarations['scripts'])
        : fromPkg.scripts,
  };

  const pkgName = typeof pkg?.['name'] === 'string' ? pkg['name'] : undefined;
  const pkgDescription = typeof pkg?.['description'] === 'string' ? pkg['description'] : undefined;
  const rawName = typeof rawManifest?.['name'] === 'string' ? rawManifest['name'] : undefined;
  const rawVersion = typeof rawManifest?.['version'] === 'string' ? rawManifest['version'] : undefined;
  const rawDescription =
    typeof rawManifest?.['description'] === 'string' ? rawManifest['description'] : undefined;
  const rawTags = Array.isArray(rawManifest?.['tags'])
    ? (rawManifest['tags'] as unknown[]).filter((tag): tag is string => typeof tag === 'string')
    : [];
  const rawCategory = typeof rawManifest?.['category'] === 'string' ? rawManifest['category'] : undefined;

  const variables =
    rawManifest && Array.isArray(rawManifest['variables'])
      ? rawManifest['variables']
      : scanTemplateVariables(templateFiles);

  const merged: Record<string, unknown> = {
    ...(rawManifest ?? {}),
    schemaVersion: 1,
    id: opts.id,
    name: opts.name?.trim() || rawName || (pkgName ? pkgName.replace(/^@[^/]+\//, '') : undefined) || opts.id,
    description: opts.description ?? rawDescription ?? pkgDescription ?? '',
    version: opts.version?.trim() || rawVersion || '1.0.0',
    projectType: opts.projectType ?? rawManifest?.['projectType'] ?? 'web',
    sourceType: opts.sourceType,
    visibility: opts.visibility ?? rawManifest?.['visibility'] ?? 'private',
    status: typeof rawManifest?.['status'] === 'string' ? rawManifest['status'] : 'published',
    adapter: rawManifest?.['adapter'] ?? detectAdapter(templateFiles, pkg),
    tags: opts.tags && opts.tags.length > 0 ? [...opts.tags] : rawTags,
    filesRoot: declaredFilesRoot,
    variables,
    declarations,
    ...(opts.category ?? rawCategory ? { category: opts.category ?? rawCategory } : {}),
    ...(opts.defaultDesignPresetId
      ? { defaultDesignPresetId: opts.defaultDesignPresetId }
      : {}),
  };

  const parsed = TemplateManifestSchema.safeParse(merged);
  if (!parsed.success) {
    throw new TemplateArchiveError(
      'INVALID_ARCHIVE',
      `模板清单校验失败：${parsed.error.issues
        .slice(0, 8)
        .map((issue) => `${issue.path.join('.') || 'manifest'}: ${issue.message}`)
        .join('; ')}`,
    );
  }
  // 自动探测的模板若原本没有 template.json，则 manifest 不随包存储；filesRoot 统一记为 '.'。
  if (!hasManifestFile) {
    parsed.data.filesRoot = '.';
  }
  return {
    manifest: parsed.data,
    templateFiles,
    hasManifestFile,
  };
}

/** 将 TemplateManifest 归一为数据库/响应中使用的完整元数据（附带市场字段）。 */
export function manifestToRecordFields(manifest: TemplateManifest) {
  return {
    id: manifest.id,
    name: manifest.name,
    description: manifest.description,
    version: manifest.version,
    project_type: manifest.projectType,
    platforms_json: JSON.stringify(manifest.platforms),
    adapter: manifest.adapter,
    preview_kind: manifest.previewKind,
    source_type: manifest.sourceType,
    visibility: manifest.visibility,
    status: manifest.status,
    category: manifest.category ?? null,
    tags_json: JSON.stringify(manifest.tags),
    author_json: manifest.author ? JSON.stringify(manifest.author) : null,
    license: manifest.license ?? null,
    homepage: manifest.homepage ?? null,
    preview_image: manifest.previewImage ?? null,
    supports_design_preset: manifest.supportsDesignPreset ? 1 : 0,
    default_design_preset_id: manifest.defaultDesignPresetId ?? null,
    variables_json: JSON.stringify(manifest.variables),
    files_root: manifest.filesRoot,
    ignore_patterns_json: JSON.stringify(manifest.ignorePatterns),
    post_scaffold_commands_json: JSON.stringify(manifest.postScaffoldCommands),
    declarations_json: JSON.stringify(manifest.declarations),
    min_node_version: manifest.minNodeVersion ?? null,
    manifest_json: JSON.stringify(manifest),
  };
}
