import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from 'node:path';
import { isSafeRelativePath } from '@daex/studio-core';
import { StudioScaffolderError } from './schemas.ts';

const WINDOWS_RESERVED_BASENAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
]);

/**
 * 将项目名称清洗为跨平台安全的文件夹名称（保留中文等 Unicode 字符，仅替换系统非法路径字符）。
 */
export function sanitizeProjectFolderName(projectName: string, fallbackSlug = 'my-web-app'): string {
  const cleaned = projectName
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/-+/g, '-')
    .replace(/^[.\s-]+|[.\s-]+$/g, '')
    .slice(0, 80)
    .replace(/[.\s-]+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..' || WINDOWS_RESERVED_BASENAMES.has(cleaned.toLowerCase())) {
    const safeFallback = fallbackSlug
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64);
    return safeFallback || 'my-web-app';
  }
  return cleaned;
}

const FORBIDDEN_POSIX_DIRS = new Set([
  '/',
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/lib',
  '/lib64',
  '/proc',
  '/root',
  '/sbin',
  '/sys',
  '/system',
  '/usr',
  '/var',
]);

const FORBIDDEN_WIN_SUBDIRS = new Set([
  'windows',
  'program files',
  'program files (x86)',
  'programdata',
  'system volume information',
]);

function normalizeForCompare(target: string): string {
  const resolved = resolve(target);
  const trimmed =
    resolved.length > 3 && (resolved.endsWith('\\') || resolved.endsWith('/'))
      ? resolved.slice(0, -1)
      : resolved;
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

function isWithinRoot(candidate: string, root: string): boolean {
  const normCandidate = normalizeForCompare(candidate);
  const normRoot = normalizeForCompare(root);
  if (normCandidate === normRoot) return true;
  const rel = relative(normRoot, normCandidate);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}

function hasRawTraversalSegment(rawPath: string): boolean {
  const normalized = rawPath.replace(/\\/g, '/');
  return normalized.split('/').some((seg) => seg === '..');
}

function assertNoControlChars(rawPath: string, label: string): void {
  for (let i = 0; i < rawPath.length; i++) {
    const code = rawPath.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new StudioScaffolderError('PATH_UNSAFE', `${label}包含非法控制字符`);
    }
  }
}

function isForbiddenSystemPath(resolvedPath: string): boolean {
  const root = parse(resolvedPath).root;
  if (normalizeForCompare(resolvedPath) === normalizeForCompare(root)) {
    return true;
  }
  const userHome = homedir();
  if (userHome && normalizeForCompare(resolvedPath) === normalizeForCompare(userHome)) {
    return true;
  }
  if (process.platform === 'win32') {
    const norm = normalizeForCompare(resolvedPath);
    const normRoot = normalizeForCompare(root);
    const rel = relative(normRoot, norm).toLowerCase();
    if (FORBIDDEN_WIN_SUBDIRS.has(rel)) return true;
    const first = rel.split(/[\\/]/)[0] ?? '';
    if (first === 'windows' || first === 'system volume information') return true;
  } else {
    const norm = normalizeForCompare(resolvedPath);
    if (FORBIDDEN_POSIX_DIRS.has(norm)) return true;
  }
  return false;
}

function realpathNearestExistingAncestor(absPath: string): {
  realAncestor: string;
  remainder: string[];
} {
  const remainder: string[] = [];
  let cursor = resolve(absPath);
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    remainder.unshift(cursor.slice(parent.length).replace(/^[\\/]+/, ''));
    cursor = parent;
  }
  let realAncestor = cursor;
  try {
    realAncestor = realpathSync(cursor);
  } catch {
    realAncestor = cursor;
  }
  return { realAncestor, remainder };
}

function assertWithinAllowedRoots(absPath: string, allowedRoots?: readonly string[]): void {
  if (!allowedRoots || allowedRoots.length === 0) return;
  const { realAncestor, remainder } = realpathNearestExistingAncestor(absPath);
  const effectivePath = remainder.length > 0 ? join(realAncestor, ...remainder) : realAncestor;
  const ok = allowedRoots.some((root) => {
    const realRoot = existsSync(root) ? realpathSync(root) : resolve(root);
    return isWithinRoot(effectivePath, realRoot);
  });
  if (!ok) {
    throw new StudioScaffolderError('PATH_UNSAFE', `目标路径超出允许的工作目录范围：${absPath}`);
  }
}

export interface PathSafetyOptions {
  allowedRoots?: readonly string[];
}

/** 校验脚手架目标目录路径：必须是安全绝对路径，禁止控制字符、`..` 穿越与系统根目录。 */
export function validateTargetDirectoryPath(
  rawPath: string,
  options: PathSafetyOptions = {},
): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new StudioScaffolderError('PATH_UNSAFE', '目标目录路径不能为空');
  }
  assertNoControlChars(trimmed, '目标目录路径');
  if (hasRawTraversalSegment(trimmed)) {
    throw new StudioScaffolderError('PATH_UNSAFE', `目标目录路径禁止包含 ".." 穿越片段：${trimmed}`);
  }
  if (!isAbsolute(trimmed)) {
    throw new StudioScaffolderError('PATH_UNSAFE', `目标目录必须是绝对路径：${trimmed}`);
  }
  const resolved = resolve(trimmed);
  if (isForbiddenSystemPath(resolved)) {
    throw new StudioScaffolderError('PATH_UNSAFE', `禁止直接将系统目录或用户根目录作为项目目录：${resolved}`);
  }
  assertWithinAllowedRoots(resolved, options.allowedRoots);
  return resolved;
}

/** 校验目标目录是否可供脚手架安全写入（默认拒绝非空目录）。 */
export function assertDirectoryWritableForScaffold(
  targetDir: string,
  allowNonEmpty: boolean,
): void {
  if (existsSync(targetDir)) {
    const lstat = lstatSync(targetDir);
    if (lstat.isSymbolicLink()) {
      throw new StudioScaffolderError('PATH_UNSAFE', `目标路径不能是符号链接：${targetDir}`);
    }
    if (!lstat.isDirectory()) {
      throw new StudioScaffolderError('CONFLICT', `目标路径已存在且不是目录：${targetDir}`);
    }
    const entries = readdirSync(targetDir);
    if (entries.length > 0 && !allowNonEmpty) {
      throw new StudioScaffolderError(
        'CONFLICT',
        `目标目录非空（包含 ${entries.length} 项），为保护已有文件已拒绝覆盖`,
        { entryCount: entries.length },
      );
    }
    return;
  }

  // 检查最近已存在的祖先目录，确保不是普通文件
  const { realAncestor } = realpathNearestExistingAncestor(targetDir);
  if (existsSync(realAncestor) && !statSync(realAncestor).isDirectory()) {
    throw new StudioScaffolderError('CONFLICT', `父路径不是有效目录：${realAncestor}`);
  }
}

function isWritableEmptyOrNewDir(candidate: string): boolean {
  if (!existsSync(candidate)) {
    const { realAncestor } = realpathNearestExistingAncestor(candidate);
    return !existsSync(realAncestor) || statSync(realAncestor).isDirectory();
  }
  const st = lstatSync(candidate);
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  return readdirSync(candidate).length === 0;
}

/**
 * 当调用方开启 `autoResolveTargetDir` 时，允许在非空目录中新建项目：
 * - 若 `targetDir` 不存在或为空目录，直接落盘到 `targetDir`；
 * - 若 `targetDir` 已存在且非空：
 *   - 若其末段名不等于项目文件夹名（说明用户直接传入了非空父目录），优先在其下新建 `<targetDir>/<项目名>`；
 *   - 若其末段名已等于项目文件夹名（或 `<targetDir>/<项目名>` 也非空），自动按 `-2`、`-3`... 递增新建全新目录；
 * - 始终保留路径安全边界与符号链接拦截，绝不覆盖已有文件。
 */
export function resolveWritableScaffoldTargetDir(
  rawPath: string,
  input: {
    projectName: string;
    fallbackSlug?: string;
    allowNonEmpty: boolean;
    autoResolveTargetDir: boolean;
    allowedRoots?: readonly string[];
  },
): string {
  const validated = validateTargetDirectoryPath(rawPath, { allowedRoots: input.allowedRoots });
  if (!input.autoResolveTargetDir) {
    assertDirectoryWritableForScaffold(validated, input.allowNonEmpty);
    return validated;
  }

  if (existsSync(validated)) {
    const st = lstatSync(validated);
    if (st.isSymbolicLink()) {
      throw new StudioScaffolderError('PATH_UNSAFE', `目标路径不能是符号链接：${validated}`);
    }
    if (st.isDirectory() && readdirSync(validated).length === 0) {
      return validated;
    }
  } else {
    assertDirectoryWritableForScaffold(validated, false);
    return validated;
  }

  const folderName = sanitizeProjectFolderName(input.projectName, input.fallbackSlug);
  const currentLeaf = basename(validated);
  const existingIsDir = existsSync(validated) && lstatSync(validated).isDirectory();
  const isAlreadyNamedAfterProject = currentLeaf.toLowerCase() === folderName.toLowerCase();

  // 若用户传入的是非空父目录（名称并非项目名），则优先在其下创建 `<targetDir>/<项目名>`；
  // 若用户传入的路径本身已以项目名结尾且非空，则在同级父目录下创建 `<项目名>-2`、`-3`...
  const parentDir = existingIsDir && !isAlreadyNamedAfterProject ? validated : dirname(validated);
  const firstCandidate = existingIsDir && !isAlreadyNamedAfterProject
    ? join(parentDir, folderName)
    : join(parentDir, `${folderName}-2`);

  const firstValidated = validateTargetDirectoryPath(firstCandidate, {
    allowedRoots: input.allowedRoots,
  });
  if (isWritableEmptyOrNewDir(firstValidated)) {
    return firstValidated;
  }

  const startSuffix = existingIsDir && !isAlreadyNamedAfterProject ? 2 : 3;
  for (let suffix = startSuffix; suffix <= 999; suffix += 1) {
    const candidate = validateTargetDirectoryPath(join(parentDir, `${folderName}-${suffix}`), {
      allowedRoots: input.allowedRoots,
    });
    if (isWritableEmptyOrNewDir(candidate)) {
      return candidate;
    }
  }

  throw new StudioScaffolderError(
    'CONFLICT',
    `目录 ${parentDir} 下已存在过多同名项目文件夹（${folderName}），请更换项目名称或保存目录`,
  );
}

/** 校验并解析模板输出文件绝对路径，防止路径穿越与中间符号链接逃逸。 */
export function resolveSafeOutputFilePath(targetDir: string, relativePath: string): string {
  const normalizedTarget = resolve(targetDir);
  if (!isSafeRelativePath(relativePath) || relativePath === '.') {
    throw new StudioScaffolderError('PATH_UNSAFE', `检测到不安全的输出文件路径：${relativePath}`);
  }
  const fullPath = resolve(normalizedTarget, relativePath);
  const rel = relative(normalizedTarget, fullPath);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new StudioScaffolderError('PATH_UNSAFE', `输出文件路径越界：${relativePath}`);
  }

  // 逐级检查已存在的目录段是否为符号链接
  const segments = rel.split(/[\\/]/).filter(Boolean);
  let cursor = normalizedTarget;
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (!segment) continue;
    cursor = join(cursor, segment);
    if (!existsSync(cursor)) break;
    const st = lstatSync(cursor);
    if (st.isSymbolicLink()) {
      throw new StudioScaffolderError('PATH_UNSAFE', `输出路径经过符号链接，已拦截：${relativePath}`);
    }
  }

  return fullPath;
}

/** 校验本地导入目录：安全绝对路径且必须为已存在目录。 */
export function validateImportDirectoryPath(
  rawPath: string,
  options: PathSafetyOptions = {},
): string {
  const resolved = validateTargetDirectoryPath(rawPath, options);
  if (!existsSync(resolved)) {
    throw new StudioScaffolderError('NOT_FOUND', `本地目录不存在：${resolved}`);
  }
  const st = lstatSync(resolved);
  if (st.isSymbolicLink()) {
    throw new StudioScaffolderError('PATH_UNSAFE', `不支持直接导入符号链接目录：${resolved}`);
  }
  if (!st.isDirectory()) {
    throw new StudioScaffolderError('VALIDATION_ERROR', `指定路径不是目录：${resolved}`);
  }
  return resolved;
}
