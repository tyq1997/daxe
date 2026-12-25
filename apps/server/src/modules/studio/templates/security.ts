import { posix } from 'node:path';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import JSZip from 'jszip';
import type { ResolvedTemplateFile } from '@daex/studio-core';

/** 模板 ZIP / 快照存储的统一安全限额。 */
export const TEMPLATE_ARCHIVE_LIMITS = {
  /** 上传 ZIP 文件本体上限（10 MB）。 */
  maxArchiveBytes: 10 * 1024 * 1024,
  /** 解压后全部文件总字节上限（30 MB），防 ZIP 炸弹。 */
  maxTotalBytes: 30 * 1024 * 1024,
  /** 单个解压文件上限（5 MB）。 */
  maxFileBytes: 5 * 1024 * 1024,
  /** ZIP 条目数量上限。 */
  maxEntries: 3000,
  /** 目录深度上限。 */
  maxDepth: 32,
} as const;

export type TemplateArchiveErrorCode =
  | 'PATH_UNSAFE'
  | 'SYMLINK_FORBIDDEN'
  | 'ARCHIVE_TOO_LARGE'
  | 'INVALID_ARCHIVE';

export class TemplateArchiveError extends Error {
  readonly code: TemplateArchiveErrorCode;

  constructor(code: TemplateArchiveErrorCode, message: string) {
    super(message);
    this.name = 'TemplateArchiveError';
    this.code = code;
  }
}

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

const SENSITIVE_BASENAMES = new Set([
  '.env',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  '.htpasswd',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'secrets.json',
  'credentials.json',
  'service-account.json',
  'serviceaccount.json',
]);

const SENSITIVE_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.ppk',
  '.secret',
  '.secrets',
]);

const PRIVATE_KEY_MARKER = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

const IGNORED_DIRECTORY_NAMES = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  '.next',
  '.nuxt',
  '.vite',
  '.cache',
  '.turbo',
  'coverage',
]);

const IGNORED_BASENAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

/** 规范化并校验 ZIP/快照中的相对路径；任何穿越、绝对路径、盘符或控制字符都会抛出。 */
export function validateTemplatePath(rawPath: string): string {
  const original = rawPath;
  if (!rawPath || rawPath.length > 512) {
    throw new TemplateArchiveError('PATH_UNSAFE', `模板文件路径长度非法：${original}`);
  }
  for (let i = 0; i < rawPath.length; i++) {
    const code = rawPath.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new TemplateArchiveError('PATH_UNSAFE', `模板文件路径包含控制字符：${JSON.stringify(original)}`);
    }
  }
  const slashNormalized = rawPath.replace(/\\/g, '/');
  if (slashNormalized.startsWith('/') || /^[a-zA-Z]:/.test(slashNormalized) || slashNormalized.startsWith('//')) {
    throw new TemplateArchiveError('PATH_UNSAFE', `模板文件路径禁止为绝对路径：${original}`);
  }
  const segments = slashNormalized.split('/');
  if (segments.some((segment) => segment === '..')) {
    throw new TemplateArchiveError('PATH_UNSAFE', `模板文件路径包含路径穿越：${original}`);
  }
  const normalized = posix.normalize(slashNormalized).replace(/^\.\//, '');
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw new TemplateArchiveError('PATH_UNSAFE', `模板文件路径非法：${original}`);
  }
  const depth = normalized.split('/').length;
  if (depth > TEMPLATE_ARCHIVE_LIMITS.maxDepth) {
    throw new TemplateArchiveError('PATH_UNSAFE', `模板文件目录层级过深：${normalized}`);
  }
  return normalized;
}

function baseNameOf(path: string): string {
  const parts = path.split('/');
  return parts[parts.length - 1] ?? path;
}

/** 判断是否为应强制过滤的敏感文件（.env* / 私钥 / 凭据）。 */
export function isSensitiveTemplatePath(relativePath: string, content?: Buffer | string): boolean {
  const normalized = relativePath.replace(/\\/g, '/');
  const base = baseNameOf(normalized).toLowerCase();
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (SENSITIVE_BASENAMES.has(base)) return true;
  const dot = base.lastIndexOf('.');
  if (dot > 0 && SENSITIVE_EXTENSIONS.has(base.slice(dot))) return true;
  if (base.startsWith('id_rsa') || base.startsWith('id_ed25519') || base.startsWith('id_ecdsa')) {
    return true;
  }
  if (content !== undefined) {
    const text = typeof content === 'string' ? content : content.toString('utf8');
    if (PRIVATE_KEY_MARKER.test(text)) return true;
    if (/^\s*(?:_authToken|\/\/registry\.[^\s]+:_authToken)\s*=/m.test(text)) return true;
  }
  return false;
}

/** 判断是否为从项目导出时必须剥离的目录/构建产物/敏感文件。 */
export function isIgnoredTemplatePath(relativePath: string, content?: Buffer | string): boolean {
  const normalized = relativePath.replace(/\\/g, '/');
  const segments = normalized.split('/');
  const base = segments[segments.length - 1] ?? normalized;
  if (IGNORED_BASENAMES.has(base)) return true;
  if (segments.some((segment) => IGNORED_DIRECTORY_NAMES.has(segment))) return true;
  if (segments.some((segment) => segment === 'dist' || segment === 'build')) return true;
  if (isSensitiveTemplatePath(normalized, content)) return true;
  return false;
}

function looksLikeSymlinkEntry(entry: JSZip.JSZipObject): boolean {
  const unixPermissions = (entry as unknown as { unixPermissions?: unknown }).unixPermissions;
  if (typeof unixPermissions === 'number' && (unixPermissions & 0o170000) === 0o120000) return true;
  const dosPermissions = (entry as unknown as { dosPermissions?: unknown }).dosPermissions;
  if (typeof dosPermissions === 'number' && dosPermissions !== 0 && (dosPermissions & 0x10) === 0) {
    const raw = entry as unknown as { _data?: { dir?: boolean } };
    if (raw._data?.dir === false && dosPermissions === 0) return false;
  }
  return false;
}

export interface ParsedZipResult {
  files: Map<string, Buffer>;
  filtered: string[];
}

/**
 * 在 JSZip 加载前直接读取 ZIP 中央目录中的原始条目名：
 * JSZip v3 会把 `../evil.txt` 静默清洗成 `evil.txt`，若只在 loadAsync 之后校验会漏掉 Zip Slip 攻击意图。
 * 这里对原始名字做严格拒绝（路径穿越/绝对路径/盘符），并提前校验 ZIP 条目数量上限。
 */
function validateRawZipCentralDirectory(buffer: Buffer, maxEntries: number): void {
  const EOCD_SIG = 0x06054b50;
  const CD_SIG = 0x02014b50;
  const EOCD64_SIG = 0x06064b50;
  const EOCD64_LOCATOR_SIG = 0x07064b50;

  let eocd = -1;
  const minEocd = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= minEocd; i--) {
    if (buffer.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    throw new TemplateArchiveError('INVALID_ARCHIVE', '无法解析 ZIP 压缩包：缺少中央目录结尾记录');
  }

  let entryCount = buffer.readUInt16LE(eocd + 10);
  let cdOffset = buffer.readUInt32LE(eocd + 16);
  if (entryCount === 0xffff || cdOffset === 0xffffffff) {
    // ZIP64：先找 EOCD64 locator（紧邻 EOCD 前 20 字节），再读 EOCD64。
    const locatorOffset = eocd - 20;
    if (
      locatorOffset >= 0 &&
      buffer.readUInt32LE(locatorOffset) === EOCD64_LOCATOR_SIG
    ) {
      const eocd64Offset = Number(buffer.readBigUInt64LE(locatorOffset + 8));
      if (
        eocd64Offset >= 0 &&
        eocd64Offset + 56 <= buffer.length &&
        buffer.readUInt32LE(eocd64Offset) === EOCD64_SIG
      ) {
        entryCount = Number(buffer.readBigUInt64LE(eocd64Offset + 32));
        cdOffset = Number(buffer.readBigUInt64LE(eocd64Offset + 48));
      }
    }
  }
  if (!Number.isFinite(entryCount) || entryCount < 0 || entryCount > maxEntries) {
    throw new TemplateArchiveError(
      'ARCHIVE_TOO_LARGE',
      `ZIP 条目数量超过上限（${maxEntries}）`,
    );
  }
  if (!Number.isFinite(cdOffset) || cdOffset < 0 || cdOffset > buffer.length) {
    throw new TemplateArchiveError('INVALID_ARCHIVE', 'ZIP 中央目录偏移非法');
  }

  let offset = cdOffset;
  for (let index = 0; index < entryCount; index++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CD_SIG) {
      throw new TemplateArchiveError('INVALID_ARCHIVE', 'ZIP 中央目录结构损坏');
    }
    const flags = buffer.readUInt16LE(offset + 8);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const nameStart = offset + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > buffer.length) {
      throw new TemplateArchiveError('INVALID_ARCHIVE', 'ZIP 条目名称越界');
    }
    const rawName = buffer
      .subarray(nameStart, nameEnd)
      .toString((flags & 0x0800) !== 0 ? 'utf8' : 'latin1');
    const normalizedRaw = rawName.replace(/\\/g, '/').replace(/\/+$/, '');
    // 对原始名字直接校验（空目录条目可能在部分工具里没有文件名，用占位名跳过）。
    if (normalizedRaw.length > 0) {
      validateTemplatePath(normalizedRaw);
    }
    offset = nameEnd + extraLen + commentLen;
  }
}

/** 安全解析 ZIP：校验每个路径、拒绝符号链接、按声明/实际大小双限流、强制过滤敏感文件。 */
export async function parseZipArchive(
  input: Buffer | Uint8Array,
  limits: typeof TEMPLATE_ARCHIVE_LIMITS = TEMPLATE_ARCHIVE_LIMITS,
): Promise<ParsedZipResult> {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buffer.length === 0) {
    throw new TemplateArchiveError('INVALID_ARCHIVE', 'ZIP 文件为空');
  }
  if (buffer.length > limits.maxArchiveBytes) {
    throw new TemplateArchiveError(
      'ARCHIVE_TOO_LARGE',
      `ZIP 文件超过大小上限（${Math.round(limits.maxArchiveBytes / 1024 / 1024)} MB）`,
    );
  }
  validateRawZipCentralDirectory(buffer, limits.maxEntries);
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buffer, { checkCRC32: false });
  } catch (error) {
    throw new TemplateArchiveError(
      'INVALID_ARCHIVE',
      `无法解析 ZIP 压缩包：${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const entries = Object.values(zip.files);
  if (entries.length > limits.maxEntries) {
    throw new TemplateArchiveError(
      'ARCHIVE_TOO_LARGE',
      `ZIP 条目数量超过上限（${limits.maxEntries}）`,
    );
  }

  const files = new Map<string, Buffer>();
  const filtered: string[] = [];
  const seenPaths = new Set<string>();
  let totalBytes = 0;

  // 先对全部条目（含目录条目）做路径与符号链接校验，避免任何目录条目混入恶意路径。
  for (const entry of entries) {
    const validated = validateTemplatePath(entry.name.replace(/\/+$/, '') || entry.name);
    if (looksLikeSymlinkEntry(entry)) {
      throw new TemplateArchiveError('SYMLINK_FORBIDDEN', `ZIP 禁止包含符号链接：${entry.name}`);
    }
    if (entry.dir) continue;
    const raw = entry as unknown as { _data?: { uncompressedSize?: number } };
    const declaredSize = raw._data?.uncompressedSize;
    if (typeof declaredSize === 'number' && declaredSize > limits.maxFileBytes) {
      throw new TemplateArchiveError(
        'ARCHIVE_TOO_LARGE',
        `ZIP 内文件超过单文件大小上限：${validated}`,
      );
    }
    if (seenPaths.has(validated)) {
      throw new TemplateArchiveError('INVALID_ARCHIVE', `ZIP 内存在重复文件路径：${validated}`);
    }
    seenPaths.add(validated);
  }

  for (const entry of entries) {
    if (entry.dir) continue;
    const validated = validateTemplatePath(entry.name);
    if (isIgnoredTemplatePath(validated)) {
      filtered.push(validated);
      continue;
    }
    let content: Buffer;
    try {
      content = await entry.async('nodebuffer');
    } catch {
      throw new TemplateArchiveError(
        'INVALID_ARCHIVE',
        `读取 ZIP 条目失败（可能已加密或不支持的压缩方式）：${validated}`,
      );
    }
    if (content.length > limits.maxFileBytes) {
      throw new TemplateArchiveError(
        'ARCHIVE_TOO_LARGE',
        `ZIP 内文件超过单文件大小上限（${Math.round(limits.maxFileBytes / 1024 / 1024)} MB）：${validated}`,
      );
    }
    if (isSensitiveTemplatePath(validated, content)) {
      filtered.push(validated);
      continue;
    }
    totalBytes += content.length;
    if (totalBytes > limits.maxTotalBytes) {
      throw new TemplateArchiveError(
        'ARCHIVE_TOO_LARGE',
        `ZIP 解压后总大小超过上限（${Math.round(limits.maxTotalBytes / 1024 / 1024)} MB）`,
      );
    }
    files.set(validated, content);
  }

  if (files.size === 0) {
    throw new TemplateArchiveError('INVALID_ARCHIVE', 'ZIP 中不包含可用的模板文件（或全部被安全策略过滤）');
  }
  return { files, filtered };
}

/** 读取本地项目目录为模板快照（跳过符号链接、敏感文件、node_modules/.git 等）。 */
export function readLocalTemplateDirectory(
  dirPath: string,
  limits: typeof TEMPLATE_ARCHIVE_LIMITS = TEMPLATE_ARCHIVE_LIMITS,
): ParsedZipResult {
  const rootStat = lstatSync(dirPath);
  if (rootStat.isSymbolicLink()) {
    throw new TemplateArchiveError('SYMLINK_FORBIDDEN', `模板源目录禁止为符号链接：${dirPath}`);
  }
  if (!rootStat.isDirectory()) {
    throw new TemplateArchiveError('INVALID_ARCHIVE', `模板源路径不是目录：${dirPath}`);
  }
  const files = new Map<string, Buffer>();
  const filtered: string[] = [];
  let totalBytes = 0;

  const walk = (absDir: string, relPrefix: string, depth: number): void => {
    if (depth > limits.maxDepth) {
      throw new TemplateArchiveError('PATH_UNSAFE', `模板源目录层级过深：${relPrefix}`);
    }
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        filtered.push(`${rel}（符号链接）`);
        continue;
      }
      const abs = join(absDir, entry.name);
      if (entry.isDirectory()) {
        if (isIgnoredTemplatePath(`${rel}/__placeholder__`)) {
          filtered.push(`${rel}/`);
          continue;
        }
        walk(abs, rel, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const validated = validateTemplatePath(rel);
      if (isIgnoredTemplatePath(validated)) {
        filtered.push(validated);
        continue;
      }
      const stat = statSync(abs);
      if (stat.size > limits.maxFileBytes) {
        throw new TemplateArchiveError(
          'ARCHIVE_TOO_LARGE',
          `模板源文件超过单文件大小上限：${validated}`,
        );
      }
      const content = readFileSync(abs);
      if (isSensitiveTemplatePath(validated, content)) {
        filtered.push(validated);
        continue;
      }
      totalBytes += content.length;
      if (totalBytes > limits.maxTotalBytes) {
        throw new TemplateArchiveError(
          'ARCHIVE_TOO_LARGE',
          '模板源目录总大小超过上限',
        );
      }
      files.set(validated, content);
    }
  };

  walk(dirPath, '', 1);
  if (files.size === 0) {
    throw new TemplateArchiveError('INVALID_ARCHIVE', '模板源目录不包含可用的模板文件');
  }
  return { files, filtered };
}

/** 多数压缩包会把项目放在单一顶层目录内，上传时自动剥离该包装目录。 */
export function stripCommonRoot(files: Map<string, Buffer>): {
  files: Map<string, Buffer>;
  strippedPrefix: string | null;
} {
  if (files.has('template.json') || files.has('package.json') || files.has('index.html')) {
    return { files, strippedPrefix: null };
  }
  const firstSegments = new Set<string>();
  let allHaveSecond = true;
  for (const path of files.keys()) {
    const idx = path.indexOf('/');
    if (idx <= 0) {
      allHaveSecond = false;
      break;
    }
    firstSegments.add(path.slice(0, idx));
  }
  if (!allHaveSecond || firstSegments.size !== 1) {
    return { files, strippedPrefix: null };
  }
  const prefix = [...firstSegments][0] ?? '';
  const stripped = new Map<string, Buffer>();
  for (const [path, content] of files) {
    const next = path.slice(prefix.length + 1);
    if (!next) continue;
    stripped.set(validateTemplatePath(next), content);
  }
  return { files: stripped, strippedPrefix: prefix };
}

/** 快照 JSON 用于受控本地存储；以 base64 无损保存二进制/文本内容。 */
export interface TemplateSnapshotJson {
  schemaVersion: 1;
  files: Array<{ path: string; contentBase64: string }>;
}

export function encodeTemplateSnapshot(files: Map<string, Buffer>): string {
  const snapshot: TemplateSnapshotJson = {
    schemaVersion: 1,
    files: [...files.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([path, content]) => ({ path, contentBase64: content.toString('base64') })),
  };
  return JSON.stringify(snapshot);
}

export function decodeTemplateSnapshot(raw: string): Map<string, Buffer> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new TemplateArchiveError('INVALID_ARCHIVE', '模板快照文件损坏：无法解析 JSON');
  }
  const obj = parsed as Partial<TemplateSnapshotJson> | null;
  if (!obj || obj.schemaVersion !== 1 || !Array.isArray(obj.files)) {
    throw new TemplateArchiveError('INVALID_ARCHIVE', '模板快照文件损坏：版本或结构不匹配');
  }
  const files = new Map<string, Buffer>();
  for (const file of obj.files) {
    if (!file || typeof file.path !== 'string' || typeof file.contentBase64 !== 'string') {
      throw new TemplateArchiveError('INVALID_ARCHIVE', '模板快照文件条目结构非法');
    }
    const validated = validateTemplatePath(file.path);
    files.set(validated, Buffer.from(file.contentBase64, 'base64'));
  }
  return files;
}

function isBinaryPath(path: string): boolean {
  const lower = path.toLowerCase();
  const dot = lower.lastIndexOf('.');
  return dot > 0 && BINARY_EXTENSIONS.has(lower.slice(dot));
}

/** 将快照文件 Map 转为脚手架渲染所需的 ResolvedTemplateFile[]。 */
export function snapshotFilesToResolved(files: Map<string, Buffer>): ResolvedTemplateFile[] {
  const resolved: ResolvedTemplateFile[] = [];
  for (const [relativePath, content] of [...files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    resolved.push({
      relativePath,
      content: isBinaryPath(relativePath) ? new Uint8Array(content) : content.toString('utf8'),
    });
  }
  return resolved;
}

export function safeSnapshotFilePath(storageDir: string, archiveId: string): string {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(archiveId)) {
    throw new TemplateArchiveError('PATH_UNSAFE', `非法归档标识：${archiveId}`);
  }
  return join(storageDir, 'archives', `${archiveId}.json`);
}

export { existsSync as templateFileExists };
