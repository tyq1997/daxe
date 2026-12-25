import { lstatSync, openSync, readSync, closeSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { SecurityError, resolveWithinRoot } from '../../lib/security.ts';

export interface WorkspaceTreeNode {
  name: string;
  /** 相对于项目根目录的 POSIX 路径（如 `src/App.tsx`）。 */
  path: string;
  type: 'dir' | 'file';
  sizeBytes?: number;
  children?: WorkspaceTreeNode[];
  truncated?: boolean;
}

export interface WorkspaceFileContent {
  path: string;
  sizeBytes: number;
  mtimeMs: number;
  encoding: 'utf8';
  binary: boolean;
  truncated: boolean;
  content: string | null;
}

export type WorkspaceFileErrorCode =
  | 'PATH_ESCAPE'
  | 'INVALID_PATH'
  | 'NOT_FOUND'
  | 'IS_DIRECTORY'
  | 'NOT_A_DIRECTORY'
  | 'SENSITIVE_FILE'
  | 'FILE_TOO_LARGE';

export class WorkspaceFileError extends Error {
  readonly code: WorkspaceFileErrorCode;
  readonly statusCode: number;

  constructor(code: WorkspaceFileErrorCode, message: string) {
    super(message);
    this.name = 'WorkspaceFileError';
    this.code = code;
    this.statusCode =
      code === 'NOT_FOUND'
        ? 404
        : code === 'PATH_ESCAPE' || code === 'SENSITIVE_FILE'
          ? 403
          : code === 'FILE_TOO_LARGE'
            ? 413
            : 400;
  }
}

const DEFAULT_IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  '.turbo',
  '.next',
  '.nuxt',
  '.cache',
  'dist',
  'coverage',
]);

const DEFAULT_IGNORED_FILES = new Set(['.DS_Store', 'Thumbs.db']);

/** 允许通过只读文件接口展示的环境示例文件（不含真实密钥）。 */
const SAFE_ENV_FILENAMES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.defaults',
]);

/** 判断相对路径是否命中敏感密钥文件（禁止通过只读接口回传）。 */
export function isSensitiveWorkspacePath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\.\//, '');
  const segments = normalized.split('/').filter(Boolean);
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (lower === '.git') return true;
    if (lower === '.env' || (lower.startsWith('.env.') && !SAFE_ENV_FILENAMES.has(lower))) {
      return true;
    }
    if (
      lower.endsWith('.pem') ||
      lower.endsWith('.key') ||
      lower.endsWith('.p12') ||
      lower.endsWith('.pfx') ||
      lower === 'id_rsa' ||
      lower === 'id_ed25519' ||
      lower === 'master.key' ||
      lower === '.npmrc'
    ) {
      return true;
    }
  }
  return false;
}

function toPosixRelative(root: string, target: string): string {
  const rel = relative(root, target);
  if (!rel) return '';
  return rel.split(sep).join('/');
}

/**
 * 严格校验目标路径在 `projectRoot` 内，防止 `..` 穿越、绝对路径逃逸、盘符逃逸、NUL 注入及软链接逃逸。
 */
export function resolveStudioWorkspacePath(projectRoot: string, candidatePath = '.'): {
  realRoot: string;
  absolutePath: string;
  relativePath: string;
} {
  const normalizedCandidate = candidatePath.trim() === '' ? '.' : candidatePath.trim();
  if (/[\0\r\n]/.test(normalizedCandidate)) {
    throw new WorkspaceFileError('INVALID_PATH', '路径包含非法控制字符');
  }
  // 对外只接受相对路径（防止传入盘符或根路径试探本机目录）
  if (
    normalizedCandidate.startsWith('/') ||
    normalizedCandidate.startsWith('\\') ||
    /^[a-zA-Z]:/.test(normalizedCandidate)
  ) {
    throw new WorkspaceFileError('PATH_ESCAPE', '仅允许访问项目根目录内的相对路径');
  }

  let realRoot: string;
  try {
    realRoot = realpathSync(resolve(projectRoot));
  } catch {
    throw new WorkspaceFileError('NOT_FOUND', `项目工作区目录不存在：${projectRoot}`);
  }

  let resolvedTarget: string;
  try {
    resolvedTarget = resolveWithinRoot(realRoot, normalizedCandidate);
  } catch (error) {
    if (error instanceof SecurityError) {
      throw new WorkspaceFileError(
        error.code === 'PATH_ESCAPE' ? 'PATH_ESCAPE' : 'INVALID_PATH',
        error.message,
      );
    }
    throw error;
  }

  const relativePath = toPosixRelative(realRoot, resolvedTarget);
  return { realRoot, absolutePath: resolvedTarget, relativePath };
}

export interface ListWorkspaceTreeOptions {
  /** 子目录相对路径，默认项目根 `.`。 */
  path?: string;
  /** 最大递归深度，默认 6（最大 12）。 */
  depth?: number;
  /** 最大返回节点总数，默认 1000（最大 5000）。 */
  maxEntries?: number;
  /** 是否包含以 `.` 开头的隐藏目录/文件（仍忽略 `.git`），默认 true（保留 `.daxe`）。 */
  includeDotfiles?: boolean;
}

/** 列出受限于项目根目录安全边界的只读文件树。 */
export function listWorkspaceTree(
  projectRoot: string,
  options: ListWorkspaceTreeOptions = {},
): { root: string; entries: WorkspaceTreeNode[]; truncated: boolean } {
  const maxDepth = Math.max(1, Math.min(12, options.depth ?? 6));
  const maxEntries = Math.max(1, Math.min(5000, options.maxEntries ?? 1000));
  const includeDotfiles = options.includeDotfiles !== false;

  const { realRoot, absolutePath, relativePath } = resolveStudioWorkspacePath(
    projectRoot,
    options.path ?? '.',
  );

  let rootStat;
  try {
    rootStat = statSync(absolutePath);
  } catch {
    throw new WorkspaceFileError('NOT_FOUND', `目录不存在：${options.path ?? '.'}`);
  }
  if (!rootStat.isDirectory()) {
    throw new WorkspaceFileError('NOT_A_DIRECTORY', `目标不是目录：${options.path ?? '.'}`);
  }

  let count = 0;
  let truncated = false;

  const walk = (dirPath: string, currentDepth: number): WorkspaceTreeNode[] => {
    let names: string[];
    try {
      names = readdirSync(dirPath);
    } catch {
      return [];
    }

    const dirs: WorkspaceTreeNode[] = [];
    const files: WorkspaceTreeNode[] = [];

    for (const name of names) {
      if (count >= maxEntries) {
        truncated = true;
        break;
      }
      if (!includeDotfiles && name.startsWith('.') && name !== '.daxe') continue;
      if (DEFAULT_IGNORED_FILES.has(name)) continue;

      const full = join(dirPath, name);
      let lst;
      try {
        lst = lstatSync(full);
      } catch {
        continue;
      }

      // 符号链接必须校验真实目标仍在项目根目录内，防止软链逃逸。
      let st = lst;
      if (lst.isSymbolicLink()) {
        try {
          const realTarget = realpathSync(full);
          const rel = relative(realRoot, realTarget);
          if (rel === '..' || rel.startsWith(`..${sep}`) || /^[a-zA-Z]:/.test(rel)) {
            continue;
          }
          st = statSync(realTarget);
        } catch {
          continue;
        }
      }

      const relPosix = toPosixRelative(realRoot, full);
      if (st.isDirectory()) {
        if (DEFAULT_IGNORED_DIRS.has(name)) continue;
        count += 1;
        const node: WorkspaceTreeNode = {
          name,
          path: relPosix,
          type: 'dir',
        };
        if (currentDepth < maxDepth) {
          node.children = walk(full, currentDepth + 1);
        } else {
          node.truncated = true;
        }
        dirs.push(node);
      } else if (st.isFile()) {
        count += 1;
        files.push({
          name,
          path: relPosix,
          type: 'file',
          sizeBytes: st.size,
        });
      }
    }

    dirs.sort((a, b) => a.name.localeCompare(b.name));
    files.sort((a, b) => a.name.localeCompare(b.name));
    return [...dirs, ...files];
  };

  const entries = walk(absolutePath, 1);
  return { root: relativePath || '.', entries, truncated };
}

export interface ReadWorkspaceFileOptions {
  /** 单文件最大读取字节数，默认 512 KiB（最大 2 MiB）。 */
  maxBytes?: number;
}

/** 严格限定在项目根目录内读取只读文本文件内容，拦截路径穿越、软链逃逸和敏感密钥文件。 */
export function readWorkspaceFile(
  projectRoot: string,
  filePath: string,
  options: ReadWorkspaceFileOptions = {},
): WorkspaceFileContent {
  if (!filePath || !filePath.trim()) {
    throw new WorkspaceFileError('INVALID_PATH', '文件路径不能为空');
  }
  const { realRoot, absolutePath, relativePath } = resolveStudioWorkspacePath(
    projectRoot,
    filePath,
  );
  if (!relativePath) {
    throw new WorkspaceFileError('IS_DIRECTORY', '不能将项目根目录当作文件读取');
  }
  if (isSensitiveWorkspacePath(relativePath)) {
    throw new WorkspaceFileError(
      'SENSITIVE_FILE',
      `禁止通过文件只读接口读取敏感文件：${basename(relativePath)}`,
    );
  }

  let st;
  try {
    // 再次确保解析后真实路径仍在项目根内
    const realTarget = realpathSync(absolutePath);
    const relCheck = relative(realRoot, realTarget);
    if (relCheck === '..' || relCheck.startsWith(`..${sep}`) || /^[a-zA-Z]:/.test(relCheck)) {
      throw new WorkspaceFileError('PATH_ESCAPE', `路径越界：${filePath}`);
    }
    st = statSync(realTarget);
  } catch (error) {
    if (error instanceof WorkspaceFileError) throw error;
    throw new WorkspaceFileError('NOT_FOUND', `文件不存在：${relativePath}`);
  }

  if (st.isDirectory()) {
    throw new WorkspaceFileError('IS_DIRECTORY', `目标是目录而非文件：${relativePath}`);
  }
  if (!st.isFile()) {
    throw new WorkspaceFileError('INVALID_PATH', `目标不是普通文件：${relativePath}`);
  }

  const maxBytes = Math.max(1024, Math.min(2 * 1024 * 1024, options.maxBytes ?? 512 * 1024));
  const readSize = Math.min(st.size, maxBytes);
  const buffer = Buffer.alloc(readSize);
  if (readSize > 0) {
    const fd = openSync(absolutePath, 'r');
    try {
      readSync(fd, buffer, 0, readSize, 0);
    } finally {
      closeSync(fd);
    }
  }

  // 检查前 8 KiB 是否存在 NUL 字节，判定二进制文件。
  const sampleLen = Math.min(buffer.length, 8192);
  let binary = false;
  for (let i = 0; i < sampleLen; i++) {
    if (buffer[i] === 0) {
      binary = true;
      break;
    }
  }

  if (binary) {
    return {
      path: relativePath,
      sizeBytes: st.size,
      mtimeMs: st.mtimeMs,
      encoding: 'utf8',
      binary: true,
      truncated: false,
      content: null,
    };
  }

  return {
    path: relativePath,
    sizeBytes: st.size,
    mtimeMs: st.mtimeMs,
    encoding: 'utf8',
    binary: false,
    truncated: st.size > maxBytes,
    content: buffer.toString('utf8'),
  };
}

/** 严格限定在项目根目录内写入 UTF-8 文本文件，拦截路径穿越、软链逃逸、目录与敏感密钥文件。 */
export function writeWorkspaceFile(
  projectRoot: string,
  filePath: string,
  content: string,
): WorkspaceFileContent {
  if (!filePath || !filePath.trim()) {
    throw new WorkspaceFileError('INVALID_PATH', '文件路径不能为空');
  }
  const { realRoot, absolutePath, relativePath } = resolveStudioWorkspacePath(
    projectRoot,
    filePath,
  );
  if (!relativePath) {
    throw new WorkspaceFileError('IS_DIRECTORY', '不能将项目根目录当作文件写入');
  }
  if (isSensitiveWorkspacePath(relativePath)) {
    throw new WorkspaceFileError(
      'SENSITIVE_FILE',
      `禁止通过文件编辑接口修改敏感文件：${basename(relativePath)}`,
    );
  }
  const maxBytes = 2 * 1024 * 1024;
  if (Buffer.byteLength(content, 'utf8') > maxBytes) {
    throw new WorkspaceFileError('FILE_TOO_LARGE', '文件内容超过 2 MiB 上限');
  }

  let existed = false;
  try {
    const existingStat = lstatSync(absolutePath);
    existed = true;
    if (existingStat.isDirectory()) {
      throw new WorkspaceFileError('IS_DIRECTORY', `目标是目录而非文件：${relativePath}`);
    }
    const realTarget = realpathSync(absolutePath);
    const relCheck = relative(realRoot, realTarget);
    if (relCheck === '..' || relCheck.startsWith(`..${sep}`) || /^[a-zA-Z]:/.test(relCheck)) {
      throw new WorkspaceFileError('PATH_ESCAPE', `路径越界：${filePath}`);
    }
    const st = statSync(realTarget);
    if (!st.isFile()) {
      throw new WorkspaceFileError('INVALID_PATH', `目标不是普通文件：${relativePath}`);
    }
  } catch (error) {
    if (error instanceof WorkspaceFileError) throw error;
    if (existed) {
      throw new WorkspaceFileError('NOT_FOUND', `文件不存在：${relativePath}`);
    }
  }

  if (!existed) {
    let realParent: string;
    try {
      realParent = realpathSync(dirname(absolutePath));
    } catch {
      throw new WorkspaceFileError('NOT_FOUND', `父目录不存在：${relativePath}`);
    }
    const parentRel = relative(realRoot, realParent);
    if (parentRel === '..' || parentRel.startsWith(`..${sep}`) || /^[a-zA-Z]:/.test(parentRel)) {
      throw new WorkspaceFileError('PATH_ESCAPE', `路径越界：${filePath}`);
    }
    if (!statSync(realParent).isDirectory()) {
      throw new WorkspaceFileError('NOT_A_DIRECTORY', `父路径不是目录：${relativePath}`);
    }
  }

  writeFileSync(absolutePath, content, 'utf8');
  const st = statSync(absolutePath);
  return {
    path: relativePath,
    sizeBytes: st.size,
    mtimeMs: st.mtimeMs,
    encoding: 'utf8',
    binary: false,
    truncated: false,
    content,
  };
}
