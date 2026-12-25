import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import {
  DesignPresetSchema,
  isSafeRelativePath,
  StudioSlugSchema,
  TemplateManifestSchema,
  TemplateQuerySchema,
  type DesignPreset,
  type DesignPresetCategory,
  type ResolvedTemplateFile,
  type TemplateManifest,
  type TemplateQuery,
} from '@daex/studio-core';

const PACKAGE_ROOT = resolve(import.meta.dirname, '..');
export const BUILTIN_TEMPLATES_DIR = join(PACKAGE_ROOT, 'templates');
export const BUILTIN_DESIGN_PRESETS_DIR = join(PACKAGE_ROOT, 'design-presets');

const DEFAULT_IGNORED_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.bmp',
  '.avif',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.pdf',
  '.zip',
  '.gz',
  '.tar',
  '.wasm',
  '.mp3',
  '.mp4',
  '.webm',
  '.ogg',
]);

export interface BuiltinTemplateRecord {
  manifest: TemplateManifest;
  templateDir: string;
  filesDir: string;
}

export interface DesignPresetFilter {
  category?: DesignPresetCategory;
  themeMode?: 'light' | 'dark' | 'both';
  q?: string;
}

function readJsonFile(filePath: string): unknown {
  return JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
}

function matchIgnorePattern(relativePath: string, patterns: readonly string[]): boolean {
  if (patterns.length === 0) return false;
  const normalized = relativePath.replace(/\\/g, '/');
  const baseName = normalized.split('/').pop() ?? normalized;
  for (const raw of patterns) {
    const pattern = raw.trim().replace(/\\/g, '/');
    if (!pattern) continue;
    if (pattern.endsWith('/')) {
      const prefix = pattern.slice(0, -1);
      if (normalized === prefix || normalized.startsWith(`${prefix}/`)) return true;
      continue;
    }
    if (!pattern.includes('*') && !pattern.includes('?')) {
      if (normalized === pattern || baseName === pattern) return true;
      continue;
    }
    const escaped = pattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '::DOUBLE_STAR::')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]')
      .replace(/::DOUBLE_STAR::/g, '.*');
    const regex = new RegExp(`^${escaped}$`);
    if (regex.test(normalized) || regex.test(baseName)) return true;
  }
  return false;
}

function isBinaryFile(filePath: string): boolean {
  return BINARY_EXTENSIONS.has(extname(filePath).toLowerCase());
}

/** 扫描并校验全部官方内置模板清单。 */
export function listBuiltinTemplates(query: Partial<TemplateQuery> = {}): TemplateManifest[] {
  const parsedQuery = TemplateQuerySchema.parse(query);
  if (!existsSync(BUILTIN_TEMPLATES_DIR)) return [];

  const entries = readdirSync(BUILTIN_TEMPLATES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  const manifests: TemplateManifest[] = [];
  for (const entry of entries) {
    const manifestPath = join(BUILTIN_TEMPLATES_DIR, entry.name, 'template.json');
    if (!existsSync(manifestPath)) continue;
    const manifest = TemplateManifestSchema.parse(readJsonFile(manifestPath));
    if (manifest.status === 'disabled' || manifest.status === 'archived') continue;
    manifests.push(manifest);
  }

  const keyword = parsedQuery.q?.trim().toLowerCase() ?? '';
  const tag = parsedQuery.tag?.trim().toLowerCase() ?? '';

  const filtered = manifests.filter((manifest) => {
    if (parsedQuery.projectType && manifest.projectType !== parsedQuery.projectType) return false;
    if (parsedQuery.sourceType && manifest.sourceType !== parsedQuery.sourceType) return false;
    if (parsedQuery.visibility && manifest.visibility !== parsedQuery.visibility) return false;
    if (tag && !manifest.tags.some((item) => item.toLowerCase() === tag)) return false;
    if (keyword) {
      const haystack = [
        manifest.id,
        manifest.name,
        manifest.description,
        manifest.category ?? '',
        ...manifest.tags,
      ]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(keyword)) return false;
    }
    return true;
  });

  if (parsedQuery.sort === 'name') {
    filtered.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  }

  return filtered.slice(0, parsedQuery.limit);
}

/** 按模板 slug 读取官方内置模板元数据与目录路径（严防路径穿越）。 */
export function getBuiltinTemplate(id: string): BuiltinTemplateRecord | null {
  const parsedSlug = StudioSlugSchema.safeParse(id);
  if (!parsedSlug.success) return null;

  const templateDir = resolve(BUILTIN_TEMPLATES_DIR, parsedSlug.data);
  if (!templateDir.startsWith(`${BUILTIN_TEMPLATES_DIR}\\`) && !templateDir.startsWith(`${BUILTIN_TEMPLATES_DIR}/`)) {
    return null;
  }

  const manifestPath = join(templateDir, 'template.json');
  if (!existsSync(manifestPath)) return null;

  const manifest = TemplateManifestSchema.parse(readJsonFile(manifestPath));
  if (!isSafeRelativePath(manifest.filesRoot)) {
    throw new Error(`模板 "${manifest.id}" 的 filesRoot 不是合法安全相对路径：${manifest.filesRoot}`);
  }
  const filesDir = resolve(templateDir, manifest.filesRoot);
  if (
    filesDir !== templateDir &&
    !filesDir.startsWith(`${templateDir}\\`) &&
    !filesDir.startsWith(`${templateDir}/`)
  ) {
    throw new Error(`模板 "${manifest.id}" 的 filesRoot 越界：${manifest.filesRoot}`);
  }

  return { manifest, templateDir, filesDir };
}

/** 递归读取指定目录下的模板文件集合（拒绝符号链接，按扩展名区分文本与二进制）。 */
export function readTemplateFilesFromDir(
  dirPath: string,
  options: { ignorePatterns?: readonly string[]; skipTemplateManifestAtRoot?: boolean } = {},
): ResolvedTemplateFile[] {
  if (!existsSync(dirPath) || !statSync(dirPath).isDirectory()) {
    throw new Error(`模板文件目录不存在：${dirPath}`);
  }

  const ignorePatterns = options.ignorePatterns ?? [];
  const files: ResolvedTemplateFile[] = [];

  const walk = (absDir: string, relPrefix: string): void => {
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (DEFAULT_IGNORED_NAMES.has(entry.name) || entry.name === '.git') continue;
      if (entry.isSymbolicLink()) {
        throw new Error(`模板目录禁止包含符号链接：${relPrefix ? `${relPrefix}/${entry.name}` : entry.name}`);
      }
      const relativePath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (options.skipTemplateManifestAtRoot && relativePath === 'template.json') continue;
      if (!isSafeRelativePath(relativePath)) {
        throw new Error(`模板文件路径不安全：${relativePath}`);
      }
      if (matchIgnorePattern(relativePath, ignorePatterns)) continue;

      const absPath = join(absDir, entry.name);
      if (entry.isDirectory()) {
        walk(absPath, relativePath);
      } else if (entry.isFile()) {
        const content = isBinaryFile(absPath)
          ? new Uint8Array(readFileSync(absPath))
          : readFileSync(absPath, 'utf8');
        files.push({ relativePath, content });
      }
    }
  };

  walk(dirPath, '');
  return files;
}

/** 递归读取内置模板的 `filesRoot` 文件集合。 */
export function readBuiltinTemplateFiles(id: string): ResolvedTemplateFile[] {
  const record = getBuiltinTemplate(id);
  if (!record) {
    throw new Error(`未找到官方内置模板：${id}`);
  }
  return readTemplateFilesFromDir(record.filesDir, {
    ignorePatterns: record.manifest.ignorePatterns,
  });
}

/** 扫描并校验全部内置 `DESIGN.md` 视觉风格预设。 */
export function listBuiltinDesignPresets(filter: DesignPresetFilter = {}): DesignPreset[] {
  if (!existsSync(BUILTIN_DESIGN_PRESETS_DIR)) return [];

  const entries = readdirSync(BUILTIN_DESIGN_PRESETS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  const presets: DesignPreset[] = [];
  for (const entry of entries) {
    const preset = loadDesignPresetDir(join(BUILTIN_DESIGN_PRESETS_DIR, entry.name));
    if (preset) presets.push(preset);
  }

  const keyword = filter.q?.trim().toLowerCase() ?? '';
  return presets.filter((preset) => {
    if (filter.category && preset.category !== filter.category) return false;
    if (filter.themeMode && filter.themeMode !== 'both' && preset.themeMode !== 'both' && preset.themeMode !== filter.themeMode) {
      return false;
    }
    if (keyword) {
      const haystack = [
        preset.id,
        preset.name,
        preset.description,
        preset.category,
        ...preset.tags,
      ]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(keyword)) return false;
    }
    return true;
  });
}

/** 按 slug 读取单个内置视觉风格预设。 */
export function getBuiltinDesignPreset(id: string): DesignPreset | null {
  const parsedSlug = StudioSlugSchema.safeParse(id);
  if (!parsedSlug.success) return null;

  const presetDir = resolve(BUILTIN_DESIGN_PRESETS_DIR, parsedSlug.data);
  if (
    !presetDir.startsWith(`${BUILTIN_DESIGN_PRESETS_DIR}\\`) &&
    !presetDir.startsWith(`${BUILTIN_DESIGN_PRESETS_DIR}/`)
  ) {
    return null;
  }
  return loadDesignPresetDir(presetDir);
}

function loadDesignPresetDir(presetDir: string): DesignPreset | null {
  const metaPath = join(presetDir, 'preset.json');
  const markdownPath = join(presetDir, 'DESIGN.md');
  if (!existsSync(metaPath) || !existsSync(markdownPath)) return null;

  const meta = readJsonFile(metaPath) as Record<string, unknown>;
  const designMarkdown = readFileSync(markdownPath, 'utf8');
  const themeCssPath = join(presetDir, 'theme.css');
  const tailwindThemeCss = existsSync(themeCssPath)
    ? readFileSync(themeCssPath, 'utf8').trim()
    : undefined;

  return DesignPresetSchema.parse({
    ...meta,
    designMarkdown,
    ...(tailwindThemeCss ? { tailwindThemeCss } : {}),
  });
}
