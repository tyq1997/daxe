/**
 * TAN-11270：Studio 每轮 AI 修改的轻量基线快照、文件级 Unified Diff 与安全一键回滚。
 *
 * 设计要点（安全第一）：
 * - 快照永远读取「当前工作区」而不是 HEAD：用户在本轮开始前的未提交改动（含暂存区）也进入基线，
 *   因此撤销 AI 改动后，用户原有的手工改动会原样保留；
 * - Git 仓库使用临时索引（GIT_INDEX_FILE）+ write-tree/commit-tree 生成私有对象，并把快照锚定到
 *   `refs/daxe/studio-turns/<turnId>`。**绝不修改** HEAD、用户索引、分支、stash 或工作区文件；
 * - 非 Git 工作区（模板未 initGit）退回到内容寻址文件快照（stateDir/blobs），保持同样的语义；
 * - 回滚时逐文件三分比对「基线 / 本轮结束快照 / 当前文件」：
 *     · 当前 == 基线：已还原（幂等跳过）；
 *     · 当前 != 本轮结束快照：说明本轮结束后文件又被手工修改，明确报告冲突并跳过、绝不覆盖；
 *     · 当前 == 本轮结束快照：安全还原基线内容（基线不存在则删除）。
 */

import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { appError } from '../../http/errors.ts';

export interface StudioScreenshotRef {
  assetId: string;
  sessionId: string;
  url?: string;
  width?: number;
  height?: number;
  capturedAt?: string;
}

export type StudioTurnFileKind = 'create' | 'modify' | 'delete';

export interface StudioTurnFileChange {
  path: string;
  kind: StudioTurnFileKind;
  additions?: number;
  deletions?: number;
  binary?: boolean;
  /** 本轮开始前该文件已存在用户的未提交改动（撤销会恢复到用户在 AI 修改前的版本）。 */
  userDirty?: boolean;
}

export interface StudioTurnConflict {
  path: string;
  reason: 'modified-after-turn' | 'rollback-failed' | 'user-dirty' | 'invalid-path';
  message: string;
}

export interface StudioTurnSnapshotMeta {
  kind: 'git' | 'files';
  gitBaselineTree?: string;
  gitAfterTree?: string;
  gitRef?: string;
  baselineFiles?: Record<string, string>;
  afterFiles?: Record<string, string>;
}

export interface StudioTurnRollbackSummary {
  ok: boolean;
  at: string;
  restored: string[];
  deleted: string[];
  skipped: string[];
  conflicts: StudioTurnConflict[];
  message: string;
}

export type StudioTurnStatus =
  | 'open'
  | 'completed'
  | 'failed'
  | 'rolled-back'
  | 'rolled-back-partial';

export interface StudioAiTurn {
  id: string;
  studioProjectId: string;
  sessionId: string | null;
  status: StudioTurnStatus;
  createdAt: string;
  finishedAt?: string;
  rolledBackAt?: string;
  prompt?: string;
  route?: string;
  snapshotKind: 'git' | 'files';
  userDirtyFiles: string[];
  changes: StudioTurnFileChange[];
  additions: number;
  deletions: number;
  baselineScreenshot?: StudioScreenshotRef | null;
  afterScreenshot?: StudioScreenshotRef | null;
  baselineScreenshotError?: string;
  error?: string;
  rollback?: StudioTurnRollbackSummary;
  snapshot?: StudioTurnSnapshotMeta;
  /** 服务端内部字段：轮次所属工作区（供后续 diff/rollback 使用）。 */
  workspacePath?: string;
}

export interface StudioTurnChanges {
  turn: StudioAiTurn | null;
  items: StudioTurnFileChange[];
  userDirtyFiles: string[];
  canRollback: boolean;
}

export interface StudioFileDiff {
  path: string;
  diff: string;
  kind: StudioTurnFileKind;
  additions: number;
  deletions: number;
  binary: boolean;
  truncated?: boolean;
  error?: string;
}

export interface StudioRollbackResult extends StudioTurnRollbackSummary {
  turnId: string;
  alreadyRolledBack?: boolean;
  turn: StudioAiTurn;
}

export interface StudioRollbackServiceOptions {
  /** 轮次记录与回退块（非 Git 模式）落盘目录，位于工作区外。 */
  stateDir: string;
  now?: () => number;
  maxTurnsPerProject?: number;
  maxFallbackFiles?: number;
  maxFallbackBytes?: number;
  maxFallbackSingleFileBytes?: number;
  gitTimeoutMs?: number;
}

type GitRunOptions = {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxBuffer?: number;
};

const GIT_SNAPSHOT_ENV_KEYS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'] as const;

function gitEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of GIT_SNAPSHOT_ENV_KEYS) delete env[key];
  delete env['GIT_OBJECT_DIRECTORY'];
  delete env['GIT_ALTERNATE_OBJECT_DIRECTORIES'];
  return { ...env, ...(extra ?? {}) };
}

function runGit(args: string[], options: GitRunOptions): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      'git',
      args,
      {
        cwd: options.cwd,
        env: gitEnv(options.env),
        timeout: options.timeoutMs ?? 60_000,
        maxBuffer: options.maxBuffer ?? 128 * 1024 * 1024,
        windowsHide: true,
        encoding: 'buffer',
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = (stderr ? Buffer.from(stderr).toString('utf8') : '').trim();
          reject(new Error(`git ${args.slice(0, 2).join(' ')} 失败：${detail || error.message}`));
          return;
        }
        resolvePromise(Buffer.from(stdout));
      },
    );
  });
}

const FALLBACK_EXCLUDED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.output',
  '.turbo',
  '.cache',
  '.vite',
  'coverage',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  '.pnpm-store',
]);

/**
 * Git 快照忽略规则：通过 `core.excludesFile` 传给临时索引操作。
 * 注意：绝不能使用 `git add -A -- . :(exclude)node_modules` 负向 pathspec，
 * 因为当项目 `.gitignore` 同样忽略 `node_modules` 时，Git 会直接报错退出
 * （`The following paths are ignored by one of your .gitignore files: node_modules`）。
 * 使用独立的 `core.excludesFile` 无论项目是否存在 `.gitignore`，都能安全、稳定、极速排除依赖、产物、数据库与备份目录。
 */
const GIT_SNAPSHOT_EXCLUDE_PATTERNS = [
  'node_modules/',
  '**/node_modules/',
  'dist/',
  'build/',
  '.next/',
  '.nuxt/',
  '.output/',
  '.turbo/',
  '.cache/',
  '.vite/',
  'coverage/',
  '.daxe/backups/',
  '**/.daxe/backups/',
  '.daxe/*.local.json',
  '**/.daxe/*.local.json',
  '.daxe/*.db',
  '.daxe/*.db-wal',
  '.daxe/*.db-shm',
  '*.sqlite',
  '*.sqlite3',
  '*.sqlite-wal',
  '*.sqlite-shm',
  '*.db-wal',
  '*.db-shm',
  '.pnpm-store/',
  '.venv/',
  'venv/',
  '__pycache__/',
  'target/',
].join('\n') + '\n';

function isExcludedSnapshotRelPath(relPath: string): boolean {
  const norm = normalizeRelPath(relPath).toLowerCase();
  if (!norm) return false;
  if (
    norm === '.daxe/backups' ||
    norm.startsWith('.daxe/backups/') ||
    norm.includes('/.daxe/backups/')
  ) {
    return true;
  }
  const base = norm.split('/').pop() ?? '';
  if (
    (norm.startsWith('.daxe/') || norm.includes('/.daxe/')) &&
    (base.endsWith('.local.json') ||
      base.endsWith('.db') ||
      base.endsWith('.db-wal') ||
      base.endsWith('.db-shm'))
  ) {
    return true;
  }
  if (
    base.endsWith('.sqlite') ||
    base.endsWith('.sqlite3') ||
    base.endsWith('.sqlite-wal') ||
    base.endsWith('.sqlite-shm') ||
    base.endsWith('.db-wal') ||
    base.endsWith('.db-shm')
  ) {
    return true;
  }
  return false;
}

function globToRegexSource(glob: string): string {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function loadWorkspaceIgnoreMatcher(
  workspacePath: string,
): (relPath: string, isDir: boolean) => boolean {
  const gitignorePath = join(workspacePath, '.gitignore');
  if (!existsSync(gitignorePath)) return () => false;
  let content = '';
  try {
    content = readFileSync(gitignorePath, 'utf8');
  } catch {
    return () => false;
  }

  const rules: Array<{ regex: RegExp; dirOnly: boolean }> = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const dirOnly = line.endsWith('/');
    const anchored = line.startsWith('/');
    const cleaned = line.replace(/^\/+/, '').replace(/\/+$/, '');
    if (!cleaned) continue;
    const hasSlash = cleaned.includes('/');
    const body = globToRegexSource(cleaned);
    let pattern: string;
    if (anchored || hasSlash) {
      pattern = `^${body}(?:/.*)?$`;
    } else {
      pattern = `^(?:.*/)?${body}(?:/.*)?$`;
    }
    try {
      rules.push({ regex: new RegExp(pattern), dirOnly });
    } catch {
      /* ignore invalid pattern */
    }
  }
  if (rules.length === 0) return () => false;
  return (relPath: string, isDir: boolean) => {
    const norm = normalizeRelPath(relPath);
    if (!norm) return false;
    for (const rule of rules) {
      if (rule.dirOnly && !isDir && !norm.includes('/')) continue;
      if (rule.dirOnly && !isDir) {
        // File inside an ignored directory matches only if the rule matches a parent dir prefix
        if (rule.regex.test(norm)) return true;
        continue;
      }
      if (rule.regex.test(norm)) return true;
    }
    return false;
  };
}

function normalizeRelPath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/^\/+/, '');
}

function safeResolve(workspacePath: string, relPath: string): string {
  if (typeof relPath !== 'string' || !relPath.trim() || relPath.includes('\0')) {
    throw appError('VALIDATION_ERROR', '文件路径无效');
  }
  const clean = normalizeRelPath(relPath);
  if (!clean || isAbsolute(clean) || clean.split('/').some((part) => part === '..' || part === '')) {
    throw appError('VALIDATION_ERROR', `非法相对路径：${relPath}`);
  }
  const root = resolve(workspacePath);
  const target = resolve(root, clean);
  const rel = relative(root, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw appError('VALIDATION_ERROR', `路径越界：${relPath}`);
  }
  return target;
}

function sha256(buffer: Buffer | string): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function sortTurns(turns: StudioAiTurn[]): StudioAiTurn[] {
  return [...turns].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
}

function linesOf(text: string): string[] {
  const lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

interface DiffOp {
  type: ' ' | '-' | '+';
  line: string;
}

function buildOps(oldLines: string[], newLines: string[]): DiffOp[] {
  const n = oldLines.length;
  const m = newLines.length;
  if (n * m > 3_000_000) {
    return [
      ...oldLines.map((line) => ({ type: '-' as const, line })),
      ...newLines.map((line) => ({ type: '+' as const, line })),
    ];
  }
  const table = new Uint32Array((n + 1) * (m + 1));
  const at = (i: number, j: number): number => i * (m + 1) + j;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[at(i, j)] =
        oldLines[i] === newLines[j]
          ? table[at(i + 1, j + 1)]! + 1
          : Math.max(table[at(i + 1, j)]!, table[at(i, j + 1)]!);
    }
  }
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ type: ' ', line: oldLines[i]! });
      i++;
      j++;
    } else if (table[at(i + 1, j)]! >= table[at(i, j + 1)]!) {
      ops.push({ type: '-', line: oldLines[i]! });
      i++;
    } else {
      ops.push({ type: '+', line: newLines[j]! });
      j++;
    }
  }
  while (i < n) ops.push({ type: '-', line: oldLines[i++]! });
  while (j < m) ops.push({ type: '+', line: newLines[j++]! });
  return ops;
}

/** 生成标准 Unified Diff（非 Git 工作区的回退路径 / 单元测试可直接使用）。 */
export function createUnifiedDiff(
  relPath: string,
  oldText: string | null,
  newText: string | null,
  contextLines = 3,
): { diff: string; additions: number; deletions: number; binary: boolean } {
  const path = normalizeRelPath(relPath);
  const oldBuf = oldText === null ? Buffer.alloc(0) : Buffer.from(oldText, 'utf8');
  const newBuf = newText === null ? Buffer.alloc(0) : Buffer.from(newText, 'utf8');
  const binary = (oldText !== null && oldBuf.includes(0)) || (newText !== null && newBuf.includes(0));
  const oldErase = oldText === null;
  const newErase = newText === null;
  if (binary) {
    return {
      diff:
        `diff --git a/${path} b/${path}\n` +
        (oldErase ? 'new file mode 100644\n' : '') +
        (newErase ? 'deleted file mode 100644\n' : '') +
        `Binary files ${oldErase ? '/dev/null' : `a/${path}`} and ${newErase ? '/dev/null' : `b/${path}`} differ\n`,
      additions: 0,
      deletions: 0,
      binary: true,
    };
  }
  const oldLines = oldErase ? [] : linesOf(oldText ?? '');
  const newLines = newErase ? [] : linesOf(newText ?? '');
  const ops = buildOps(oldLines, newLines);
  let additions = 0;
  let deletions = 0;
  for (const op of ops) {
    if (op.type === '+') additions++;
    else if (op.type === '-') deletions++;
  }
  const lines: string[] = [`diff --git a/${path} b/${path}`];
  if (oldErase) lines.push('new file mode 100644');
  if (newErase) lines.push('deleted file mode 100644');
  lines.push(`--- ${oldErase ? '/dev/null' : `a/${path}`}`);
  lines.push(`+++ ${newErase ? '/dev/null' : `b/${path}`}`);

  const changed = ops.map((op) => op.type !== ' ');
  const hunks: Array<{ start: number; end: number }> = [];
  for (let index = 0; index < ops.length; index++) {
    if (!changed[index]) continue;
    const start = Math.max(0, index - contextLines);
    let end = index;
    while (end + 1 < ops.length) {
      const nextChanged = changed[end + 1];
      if (nextChanged) {
        end++;
        continue;
      }
      // 允许中间最多 contextLines 行未变更内容
      let probe = end + 1;
      let gap = 0;
      while (probe < ops.length && !changed[probe] && gap <= contextLines) {
        probe++;
        gap++;
      }
      if (probe < ops.length && changed[probe] && gap <= contextLines) {
        end = probe;
        continue;
      }
      break;
    }
    const withContextEnd = Math.min(ops.length - 1, end + contextLines);
    const last = hunks[hunks.length - 1];
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, withContextEnd);
    } else {
      hunks.push({ start, end: withContextEnd });
    }
    index = end;
  }

  let oldPos = 1;
  let newPos = 1;
  let opCursor = 0;
  for (const hunk of hunks) {
    while (opCursor < hunk.start) {
      if (ops[opCursor]!.type !== '+') oldPos++;
      if (ops[opCursor]!.type !== '-') newPos++;
      opCursor++;
    }
    let oldCount = 0;
    let newCount = 0;
    for (let index = hunk.start; index <= hunk.end; index++) {
      if (ops[index]!.type !== '+') oldCount++;
      if (ops[index]!.type !== '-') newCount++;
    }
    const oldStart = oldCount === 0 ? oldPos - 1 : oldPos;
    const newStart = newCount === 0 ? newPos - 1 : newPos;
    lines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (let index = hunk.start; index <= hunk.end; index++) {
      lines.push(`${ops[index]!.type}${ops[index]!.line}`);
    }
    while (opCursor <= hunk.end) {
      if (ops[opCursor]!.type !== '+') oldPos++;
      if (ops[opCursor]!.type !== '-') newPos++;
      opCursor++;
    }
  }
  return { diff: `${lines.join('\n')}\n`, additions, deletions, binary: false };
}

/**
 * 轮次快照与回滚服务。与 Fastify 无关，可直接做单元测试。
 */
export class StudioRollbackService {
  readonly stateDir: string;
  private readonly now: () => number;
  private readonly maxTurnsPerProject: number;
  private readonly maxFallbackFiles: number;
  private readonly maxFallbackBytes: number;
  private readonly maxFallbackSingleFileBytes: number;
  private readonly gitTimeoutMs: number;
  private lockChain: Promise<void> = Promise.resolve();

  constructor(options: StudioRollbackServiceOptions) {
    this.stateDir = resolve(options.stateDir);
    this.now = options.now ?? (() => Date.now());
    this.maxTurnsPerProject = Math.max(3, options.maxTurnsPerProject ?? 30);
    this.maxFallbackFiles = Math.max(50, options.maxFallbackFiles ?? 8000);
    this.maxFallbackBytes = Math.max(1024 * 1024, options.maxFallbackBytes ?? 96 * 1024 * 1024);
    this.maxFallbackSingleFileBytes = Math.max(
      1024,
      options.maxFallbackSingleFileBytes ?? 8 * 1024 * 1024,
    );
    this.gitTimeoutMs = options.gitTimeoutMs ?? 60_000;
  }

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lockChain.then(fn, fn);
    this.lockChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private projectFile(studioProjectId: string): string {
    const safeId = encodeURIComponent(studioProjectId).replace(/[^A-Za-z0-9._-]/g, '_');
    return join(this.stateDir, 'turns', `${safeId}.json`);
  }

  private readTurns(studioProjectId: string): StudioAiTurn[] {
    const file = this.projectFile(studioProjectId);
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as { turns?: unknown };
      if (!Array.isArray(raw.turns)) return [];
      return raw.turns.filter(
        (item): item is StudioAiTurn =>
          Boolean(item) && typeof item === 'object' && typeof (item as StudioAiTurn).id === 'string',
      );
    } catch {
      return [];
    }
  }

  private writeTurns(studioProjectId: string, turns: StudioAiTurn[]): void {
    const file = this.projectFile(studioProjectId);
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, turns }, null, 2), 'utf8');
    renameSync(tmp, file);
  }

  private pruneTurns(studioProjectId: string, turns: StudioAiTurn[]): StudioAiTurn[] {
    const sorted = sortTurns(turns);
    const kept = sorted.slice(0, this.maxTurnsPerProject);
    const removed = sorted.slice(this.maxTurnsPerProject);
    for (const turn of removed) {
      const ref = turn.snapshot?.gitRef;
      const workspacePath = turn.workspacePath;
      if (ref && workspacePath) {
        const gitDir = this.resolveGitDir(workspacePath);
        if (gitDir && ref.startsWith('refs/daxe/studio-turns/')) {
          try {
            rmSync(join(gitDir, 'refs', 'daxe', 'studio-turns', turn.id), { force: true });
          } catch {
            // 清理旧快照 ref 失败不影响本轮
          }
        }
      }
    }
    return kept;
  }

  /** 读取项目最近一轮（可按 turnId 精确指定）。 */
  getTurn(studioProjectId: string, turnId?: string): StudioAiTurn | null {
    const turns = this.readTurns(studioProjectId);
    if (turnId) return turns.find((turn) => turn.id === turnId) ?? null;
    return sortTurns(turns)[0] ?? null;
  }

  listTurns(studioProjectId: string, limit = 10): StudioAiTurn[] {
    return sortTurns(this.readTurns(studioProjectId)).slice(0, Math.max(1, Math.min(50, limit)));
  }

  getChanges(studioProjectId: string, turnId?: string): StudioTurnChanges {
    const turn = this.getTurn(studioProjectId, turnId);
    return {
      turn,
      items: turn?.changes ?? [],
      userDirtyFiles: turn?.userDirtyFiles ?? [],
      canRollback:
        Boolean(turn) &&
        (turn!.status === 'completed' || turn!.status === 'rolled-back-partial') &&
        turn!.changes.length > 0,
    };
  }

  /**
   * 仅当工作区本身就是 Git 仓库根目录时启用 Git 快照（`.git` 目录或 gitdir 指针）。
   * 直接读文件系统而不再额外 spawn git —— 在 Windows 上每个 git 进程约 0.4–1.5s，
   * 每轮快照需要把进程次数压到最低。
   */
  private resolveGitDir(workspacePath: string): string | null {
    const dotGit = join(workspacePath, '.git');
    try {
      if (!existsSync(dotGit)) return null;
      const st = statSync(dotGit);
      if (st.isDirectory()) return dotGit;
      if (!st.isFile()) return null;
      const content = readFileSync(dotGit, 'utf8').trim();
      const match = /^gitdir:\s*(.+)$/im.exec(content);
      if (!match) return null;
      const dir = resolve(workspacePath, match[1]!.trim());
      return existsSync(dir) ? dir : null;
    } catch {
      return null;
    }
  }

  /** 懒写入/同步一份共享的快照排除规则文件，供 `git -c core.excludesFile=...` 复用。 */
  private ensureSnapshotExcludesFile(): string {
    const file = join(this.stateDir, '.studio-snapshot-ignore');
    let current = '';
    try {
      if (existsSync(file)) current = readFileSync(file, 'utf8');
    } catch {
      current = '';
    }
    if (current !== GIT_SNAPSHOT_EXCLUDE_PATTERNS) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, GIT_SNAPSHOT_EXCLUDE_PATTERNS, 'utf8');
    }
    return file.replace(/\\/g, '/');
  }

  private async readUserDirtyFiles(workspacePath: string): Promise<string[]> {
    try {
      const excludesFile = this.ensureSnapshotExcludesFile();
      const out = await runGit(
        [
          '-c',
          `core.excludesFile=${excludesFile}`,
          '--no-optional-locks',
          'status',
          '--porcelain=v1',
          '-z',
          '--untracked-files=all',
          '--no-renames',
        ],
        { cwd: workspacePath, timeoutMs: this.gitTimeoutMs },
      );
      const dirty: string[] = [];
      for (const entry of out.toString('utf8').split('\0')) {
        if (entry.length > 3) dirty.push(normalizeRelPath(entry.slice(3)));
      }
      return [...new Set(dirty)].sort();
    } catch {
      return [];
    }
  }

  /** 用临时索引把「当前工作区」写成 tree 对象；绝不触碰用户真实索引与 HEAD。 */
  private async writeWorkingTree(workspacePath: string, gitDir: string): Promise<string> {
    const tempIndex = join(tmpdir(), `daxe-studio-index-${randomUUID()}`);
    try {
      const realIndex = join(gitDir, 'index');
      if (existsSync(realIndex)) copyFileSync(realIndex, tempIndex);
      const env = { GIT_INDEX_FILE: tempIndex };
      const excludesFile = this.ensureSnapshotExcludesFile();
      // 禁止行尾自动转换，保证前后快照与回滚字节级一致；通过 core.excludesFile 安全排除依赖与产物目录，
      // 兼容项目自带 `.gitignore` 与无 `.gitignore` 两种场景。
      const common = [
        '-c',
        'core.autocrlf=false',
        '-c',
        'core.safecrlf=false',
        '-c',
        `core.excludesFile=${excludesFile}`,
      ];
      await runGit([...common, 'add', '-A', '--', '.'], {
        cwd: workspacePath,
        env,
        timeoutMs: this.gitTimeoutMs,
      });
      return (
        await runGit([...common, 'write-tree'], {
          cwd: workspacePath,
          env,
          timeoutMs: this.gitTimeoutMs,
        })
      )
        .toString('utf8')
        .trim();
    } finally {
      // Windows 下 git 超时退出瞬间可能短暂持有 `.lock` 句柄，清理失败不应掩盖原始错误或抛出 EPERM。
      try {
        rmSync(tempIndex, { force: true });
      } catch {
        /* ignore transient cleanup lock */
      }
      try {
        rmSync(`${tempIndex}.lock`, { force: true });
      } catch {
        /* ignore transient cleanup lock */
      }
    }
  }

  private async createGitTurnSnapshot(
    workspacePath: string,
    gitDir: string,
    turnId: string,
  ): Promise<{ meta: StudioTurnSnapshotMeta; userDirtyFiles: string[] }> {
    // git status 与临时索引写入互不依赖，并行压缩本轮快照耗时。
    const [userDirtyFiles, baselineTree] = await Promise.all([
      this.readUserDirtyFiles(workspacePath),
      this.writeWorkingTree(workspacePath, gitDir),
    ]);
    const timestamp = new Date(this.now()).toISOString();
    const commit = (
      await runGit(
        ['commit-tree', baselineTree, '-m', `daxe studio baseline ${turnId} ${timestamp}`],
        {
          cwd: workspacePath,
          timeoutMs: this.gitTimeoutMs,
          env: {
            GIT_AUTHOR_NAME: 'Daxe Studio',
            GIT_AUTHOR_EMAIL: 'studio@daxe.local',
            GIT_COMMITTER_NAME: 'Daxe Studio',
            GIT_COMMITTER_EMAIL: 'studio@daxe.local',
            GIT_AUTHOR_DATE: timestamp,
            GIT_COMMITTER_DATE: timestamp,
          },
        },
      )
    )
      .toString('utf8')
      .trim();
    const gitRef = `refs/daxe/studio-turns/${turnId}`;
    // 直接写入 loose ref 文件，等价 update-ref 且少一次 git 进程。
    const refFile = join(gitDir, 'refs', 'daxe', 'studio-turns', turnId);
    mkdirSync(dirname(refFile), { recursive: true });
    writeFileSync(refFile, `${commit}\n`, 'utf8');
    return {
      meta: { kind: 'git', gitBaselineTree: baselineTree, gitRef },
      userDirtyFiles,
    };
  }

  private async collectFallbackFiles(workspacePath: string): Promise<Record<string, string>> {
    const root = resolve(workspacePath);
    const ignoreMatcher = loadWorkspaceIgnoreMatcher(root);
    const files: Record<string, string> = {};
    let totalBytes = 0;
    let count = 0;
    const blobsDir = join(this.stateDir, 'blobs');
    mkdirSync(blobsDir, { recursive: true });

    const walk = async (dir: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const full = join(dir, entry.name);
        const rel = relative(root, full).split(sep).join('/');
        if (entry.isDirectory()) {
          if (FALLBACK_EXCLUDED_DIRS.has(entry.name)) continue;
          if (isExcludedSnapshotRelPath(rel) || ignoreMatcher(rel, true)) continue;
          await walk(full);
          continue;
        }
        if (!entry.isFile()) continue;
        if (isExcludedSnapshotRelPath(rel) || ignoreMatcher(rel, false)) continue;
        const st = await stat(full);
        // 跳过超大单个二进制/数据文件，避免把备份包或素材读入内存并阻断整个工作区快照。
        if (st.size > this.maxFallbackSingleFileBytes) continue;
        count++;
        if (count > this.maxFallbackFiles) {
          throw appError(
            'VALIDATION_ERROR',
            `工作区文件数超过快照上限（${this.maxFallbackFiles}），请初始化 Git 或精简工作区`,
          );
        }
        totalBytes += st.size;
        if (totalBytes > this.maxFallbackBytes) {
          throw appError(
            'VALIDATION_ERROR',
            `工作区体积超过快照上限（${Math.round(this.maxFallbackBytes / 1024 / 1024)}MB），请初始化 Git 或精简工作区`,
          );
        }
        const content = await readFile(full);
        const hash = sha256(content);
        const blobPath = join(blobsDir, hash);
        if (!existsSync(blobPath)) await writeFile(blobPath, content);
        files[rel] = hash;
      }
    };
    await walk(root);
    return files;
  }

  private async readBlob(hash: string): Promise<Buffer | null> {
    try {
      return await readFile(join(this.stateDir, 'blobs', hash));
    } catch {
      return null;
    }
  }

  private async createFallbackSnapshot(workspacePath: string): Promise<StudioTurnSnapshotMeta> {
    return {
      kind: 'files',
      baselineFiles: await this.collectFallbackFiles(workspacePath),
    };
  }

  /** 开始一轮 AI 修改：记录工作区基线（含用户未提交改动）与基线截图引用。 */
  async beginTurn(input: {
    studioProjectId: string;
    workspacePath: string;
    sessionId?: string | null;
    prompt?: string;
    route?: string;
    baselineScreenshot?: StudioScreenshotRef | null;
    baselineScreenshotError?: string;
  }): Promise<StudioAiTurn> {
    return this.locked(async () => {
      if (!existsSync(input.workspacePath) || !statSync(input.workspacePath).isDirectory()) {
        throw appError('VALIDATION_ERROR', `工作区目录不存在：${input.workspacePath}`);
      }
      const existing = this.readTurns(input.studioProjectId);
      const open = sortTurns(existing).find((turn) => turn.status === 'open');
      let refreshed = existing;
      if (open) {
        // 上一轮没有正常收尾（刷新/崩溃/重试）：用当前工作区尽力收尾，避免新基线覆盖未结算改动。
        try {
          await this.finishTurnInternal(input.studioProjectId, open.id);
          refreshed = this.readTurns(input.studioProjectId);
        } catch {
          open.status = 'failed';
          open.error = '上一轮未正常结束，自动收尾失败';
          open.finishedAt = new Date(this.now()).toISOString();
          refreshed = existing.map((turn) => (turn.id === open.id ? open : turn));
          this.writeTurns(input.studioProjectId, refreshed);
        }
      }

      const gitDir = this.resolveGitDir(input.workspacePath);
      const turnId = randomUUID();
      const createdAt = new Date(this.now()).toISOString();
      let userDirtyFiles: string[] = [];
      let snapshot: StudioTurnSnapshotMeta;
      if (gitDir) {
        const git = await this.createGitTurnSnapshot(input.workspacePath, gitDir, turnId);
        snapshot = git.meta;
        userDirtyFiles = git.userDirtyFiles;
      } else {
        snapshot = await this.createFallbackSnapshot(input.workspacePath);
      }
      const turn: StudioAiTurn = {
        id: turnId,
        studioProjectId: input.studioProjectId,
        sessionId: input.sessionId ?? null,
        status: 'open',
        createdAt,
        ...(input.prompt ? { prompt: input.prompt.slice(0, 2000) } : {}),
        ...(input.route ? { route: input.route.slice(0, 512) } : {}),
        snapshotKind: snapshot.kind,
        userDirtyFiles,
        changes: [],
        additions: 0,
        deletions: 0,
        ...(input.baselineScreenshot !== undefined ? { baselineScreenshot: input.baselineScreenshot } : {}),
        ...(input.baselineScreenshotError
          ? { baselineScreenshotError: input.baselineScreenshotError.slice(0, 1000) }
          : {}),
        snapshot,
        workspacePath: input.workspacePath,
      };
      const next = this.pruneTurns(input.studioProjectId, [...refreshed, turn]);
      this.writeTurns(input.studioProjectId, next);
      return this.getTurn(input.studioProjectId, turnId)!;
    });
  }

  /** 基线截图在快照完成后异步落定（截图与 Git 快照并行，避免阻塞 AI 发送）。 */
  attachBaselineScreenshot(
    studioProjectId: string,
    turnId: string,
    screenshot: StudioScreenshotRef | null,
    error?: string,
  ): StudioAiTurn | null {
    const turns = this.readTurns(studioProjectId);
    const turn = turns.find((item) => item.id === turnId);
    if (!turn) return null;
    turn.baselineScreenshot = screenshot;
    if (error) turn.baselineScreenshotError = error.slice(0, 1000);
    else delete turn.baselineScreenshotError;
    this.writeTurns(studioProjectId, turns);
    return turn;
  }

  /** 结束一轮 AI 修改：抓取本轮结束 tree 并计算 AI 改动文件集与行数统计。 */
  async finishTurn(
    studioProjectId: string,
    turnId?: string,
    extras: { afterScreenshot?: StudioScreenshotRef | null } = {},
  ): Promise<StudioAiTurn> {
    return this.locked(async () => {
      const turns = this.readTurns(studioProjectId);
      const target = turnId
        ? turns.find((turn) => turn.id === turnId)
        : sortTurns(turns).find((turn) => turn.status === 'open');
      if (!target) {
        throw appError('NOT_FOUND', turnId ? `AI 修改轮次不存在：${turnId}` : '当前没有进行中的 AI 修改轮次');
      }
      if (target.status !== 'open') {
        // 幂等：已完成（甚至已回滚）的轮次绝不再重新采样工作区，
        // 否则一旦期间发生用户手工编辑，会把用户改动误并入「AI 改动集」。
        if (extras.afterScreenshot !== undefined) {
          target.afterScreenshot = extras.afterScreenshot;
          this.writeTurns(studioProjectId, turns);
        }
        return target;
      }
      if (extras.afterScreenshot !== undefined) {
        target.afterScreenshot = extras.afterScreenshot;
      }
      await this.computeAfterState(studioProjectId, target, turns);
      return this.getTurn(studioProjectId, target.id)!;
    });
  }

  private async finishTurnInternal(studioProjectId: string, turnId: string): Promise<StudioAiTurn> {
    const turns = this.readTurns(studioProjectId);
    const target = turns.find((turn) => turn.id === turnId);
    if (!target) throw appError('NOT_FOUND', `AI 修改轮次不存在：${turnId}`);
    if (target.status !== 'open') return target;
    await this.computeAfterState(studioProjectId, target, turns);
    return this.getTurn(studioProjectId, turnId)!;
  }

  private getTurnWorkspace(turn: StudioAiTurn, fallback?: string): string {
    const ws = turn.workspacePath ?? fallback;
    if (!ws) throw appError('CONFLICT', '缺少工作区路径，无法继续轮次快照');
    return ws;
  }

  private async computeAfterState(
    studioProjectId: string,
    target: StudioAiTurn,
    turns: StudioAiTurn[],
  ): Promise<void> {
    const workspacePath = this.getTurnWorkspace(target);
    try {
      if (target.snapshot?.kind === 'git') {
        const baselineTree = target.snapshot.gitBaselineTree;
        if (!baselineTree) throw new Error('缺少 Git 基线 tree');
        const gitDir = this.resolveGitDir(workspacePath);
        if (!gitDir) throw new Error('工作区已不再是 Git 仓库，无法结束 Git 快照');
        const afterTree = await this.writeWorkingTree(workspacePath, gitDir);
        const changes = await this.diffGitTrees(workspacePath, baselineTree, afterTree);
        target.changes = changes.map((change) => ({
          ...change,
          ...(target.userDirtyFiles.includes(change.path) ? { userDirty: true } : {}),
        }));
        target.additions = target.changes.reduce((sum, item) => sum + (item.additions ?? 0), 0);
        target.deletions = target.changes.reduce((sum, item) => sum + (item.deletions ?? 0), 0);
        target.snapshot = { ...target.snapshot, gitAfterTree: afterTree };
      } else {
        const afterFiles = await this.collectFallbackFiles(workspacePath);
        const baselineFiles = target.snapshot?.baselineFiles ?? {};
        const changes: StudioTurnFileChange[] = [];
        const paths = new Set([...Object.keys(baselineFiles), ...Object.keys(afterFiles)]);
        for (const path of [...paths].sort()) {
          const before = baselineFiles[path];
          const after = afterFiles[path];
          if (before === after) continue;
          const kind: StudioTurnFileKind = before === undefined ? 'create' : after === undefined ? 'delete' : 'modify';
          changes.push({
            path,
            kind,
            ...(target.userDirtyFiles.includes(path) ? { userDirty: true } : {}),
          });
        }
        target.changes = changes;
        target.additions = 0;
        target.deletions = 0;
        target.snapshot = { kind: 'files', ...(target.snapshot ?? {}), afterFiles };
      }
      target.status = 'completed';
      target.finishedAt = new Date(this.now()).toISOString();
      delete target.error;
    } catch (error) {
      target.status = 'failed';
      target.error = error instanceof Error ? error.message : String(error);
      target.finishedAt = new Date(this.now()).toISOString();
      this.writeTurns(studioProjectId, turns);
      throw error;
    }
    const next = this.pruneTurns(studioProjectId, turns);
    this.writeTurns(studioProjectId, next);
  }

  private async diffGitTrees(
    workspacePath: string,
    baselineTree: string,
    afterTree: string,
  ): Promise<StudioTurnFileChange[]> {
    // 一次 git 进程同时拿 raw 状态与 numstat（Windows 下每次 spawn 成本较高）。
    const output = (
      await runGit(
        ['diff-tree', '-r', '--raw', '--numstat', '-z', '--no-renames', baselineTree, afterTree],
        { cwd: workspacePath, timeoutMs: this.gitTimeoutMs },
      )
    ).toString('utf8');
    const tokens = output.split('\0');
    const statuses = new Map<string, string>();
    const stats = new Map<string, { additions: number; deletions: number; binary: boolean }>();
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index]!;
      if (!token) continue;
      if (token.startsWith(':')) {
        const path = tokens[++index];
        if (!path) continue;
        const parts = token.slice(1).split(' ');
        statuses.set(normalizeRelPath(path), parts[parts.length - 1] ?? 'M');
      } else if (token.includes('\t')) {
        const [addRaw, delRaw, ...rest] = token.split('\t');
        const path = normalizeRelPath(rest.join('\t'));
        if (!path) continue;
        if (addRaw === '-' || delRaw === '-') {
          stats.set(path, { additions: 0, deletions: 0, binary: true });
        } else {
          stats.set(path, {
            additions: Number(addRaw) || 0,
            deletions: Number(delRaw) || 0,
            binary: false,
          });
        }
      }
    }
    const changes: StudioTurnFileChange[] = [];
    for (const [path, status] of statuses) {
      const kind: StudioTurnFileKind = status.startsWith('A')
        ? 'create'
        : status.startsWith('D')
          ? 'delete'
          : 'modify';
      const stat = stats.get(path);
      changes.push({
        path,
        kind,
        ...(stat ? { additions: stat.additions, deletions: stat.deletions, binary: stat.binary } : {}),
      });
    }
    return changes.sort((a, b) => a.path.localeCompare(b.path));
  }

  private async readGitTreeFile(
    workspacePath: string,
    tree: string,
    relPath: string,
  ): Promise<Buffer | null> {
    try {
      return await runGit(['cat-file', '-p', `${tree}:${normalizeRelPath(relPath)}`], {
        cwd: workspacePath,
        timeoutMs: this.gitTimeoutMs,
      });
    } catch {
      return null;
    }
  }

  /**
   * 单次 git cat-file --batch 读取多个 blob（回滚时每条路径要读基线/结束两份），
   * 避免在 Windows 上为每个文件各 spawn 一次 git（每次约 0.4–1.5s）。
   */
  private readGitBlobBatch(
    workspacePath: string,
    requests: ReadonlyArray<{ key: string; spec: string }>,
  ): Promise<Map<string, Buffer | null>> {
    if (requests.length === 0) return Promise.resolve(new Map());
    return new Promise((resolvePromise) => {
      const result = new Map<string, Buffer | null>();
      const child = spawn('git', ['cat-file', '--batch'], {
        cwd: workspacePath,
        env: gitEnv(),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      const chunks: Buffer[] = [];
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
      }, this.gitTimeoutMs);
      timer.unref?.();
      child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
      child.once('error', () => {
        clearTimeout(timer);
        resolvePromise(result);
      });
      child.once('close', () => {
        clearTimeout(timer);
        const out = Buffer.concat(chunks);
        let offset = 0;
        for (const request of requests) {
          if (offset >= out.length) {
            result.set(request.key, null);
            continue;
          }
          const newline = out.indexOf(0x0a, offset);
          if (newline < 0) {
            result.set(request.key, null);
            continue;
          }
          const header = out.subarray(offset, newline).toString('utf8');
          offset = newline + 1;
          if (header.endsWith(' missing') || header.includes(' ambiguous') || header.includes(' filter')) {
            result.set(request.key, null);
            continue;
          }
          const parts = header.split(' ');
          const size = Number(parts[parts.length - 1]);
          if (!Number.isFinite(size) || size < 0 || offset + size > out.length) {
            result.set(request.key, null);
            continue;
          }
          result.set(request.key, Buffer.from(out.subarray(offset, offset + size)));
          offset += size + 1; // 跳过内容后的换行
        }
        resolvePromise(result);
      });
      try {
        child.stdin.end(`${requests.map((item) => item.spec).join('\n')}\n`);
      } catch {
        result.clear();
      }
    });
  }

  /** 一次性读取本轮所有改动文件的基线与结束快照内容（供回滚使用）。 */
  private async loadTurnFileSnapshots(
    turn: StudioAiTurn,
    workspacePath: string,
  ): Promise<Map<string, { baseline: Buffer | null; after: Buffer | null }>> {
    const out = new Map<string, { baseline: Buffer | null; after: Buffer | null }>();
    if (turn.snapshot?.kind === 'git') {
      const baselineTree = turn.snapshot.gitBaselineTree;
      const afterTree = turn.snapshot.gitAfterTree;
      if (!baselineTree || !afterTree) throw appError('CONFLICT', '本轮快照尚未完成，无法回滚');
      const requests = turn.changes.flatMap((change) => [
        { key: `b:${change.path}`, spec: `${baselineTree}:${normalizeRelPath(change.path)}` },
        { key: `a:${change.path}`, spec: `${afterTree}:${normalizeRelPath(change.path)}` },
      ]);
      const blobs = await this.readGitBlobBatch(workspacePath, requests);
      if (blobs.size !== requests.length) {
        throw appError('CONFLICT', '读取 Git 快照内容失败，无法安全撤销');
      }
      for (const change of turn.changes) {
        out.set(change.path, {
          baseline: blobs.get(`b:${change.path}`) ?? null,
          after: blobs.get(`a:${change.path}`) ?? null,
        });
      }
      return out;
    }
    for (const change of turn.changes) {
      const baseHash = turn.snapshot?.baselineFiles?.[change.path];
      const afterHash = turn.snapshot?.afterFiles?.[change.path];
      out.set(change.path, {
        baseline: baseHash ? await this.readBlob(baseHash) : null,
        after: afterHash ? await this.readBlob(afterHash) : null,
      });
    }
    return out;
  }

  private async readWorkspaceFileIfExists(target: string): Promise<Buffer | null | 'not-file'> {
    try {
      const st = await stat(target);
      if (!st.isFile()) return 'not-file';
      return await readFile(target);
    } catch {
      return null;
    }
  }

  private async getBaselineAndAfter(
    workspacePath: string,
    turn: StudioAiTurn,
    relPath: string,
  ): Promise<{ baseline: Buffer | null; after: Buffer | null }> {
    if (turn.snapshot?.kind === 'git') {
      const baselineTree = turn.snapshot.gitBaselineTree;
      const afterTree = turn.snapshot.gitAfterTree;
      if (!baselineTree || !afterTree) throw appError('CONFLICT', '本轮快照尚未完成，无法生成差异');
      return {
        baseline: await this.readGitTreeFile(workspacePath, baselineTree, relPath),
        after: await this.readGitTreeFile(workspacePath, afterTree, relPath),
      };
    }
    const baseHash = turn.snapshot?.baselineFiles?.[relPath];
    const afterHash = turn.snapshot?.afterFiles?.[relPath];
    return {
      baseline: baseHash ? await this.readBlob(baseHash) : null,
      after: afterHash ? await this.readBlob(afterHash) : null,
    };
  }

  /** 单文件 Unified Diff（基于本轮固定的基线与结束快照，不随之后的手工编辑变化）。 */
  async getDiff(studioProjectId: string, relPath: string, turnId?: string): Promise<StudioFileDiff> {
    const turn = this.getTurn(studioProjectId, turnId);
    if (!turn) throw appError('NOT_FOUND', '尚无 AI 修改记录');
    const path = normalizeRelPath(relPath);
    const change = turn.changes.find((item) => item.path === path);
    if (!change) throw appError('NOT_FOUND', `本轮 AI 修改未包含文件：${path}`);
    if (turn.status === 'open' || turn.status === 'failed' || !turn.snapshot?.gitAfterTree && !turn.snapshot?.afterFiles) {
      throw appError('CONFLICT', '本轮 AI 修改尚未完成，暂无法生成 Diff');
    }
    const workspacePath = this.getTurnWorkspace(turn);
    if (turn.snapshot?.kind === 'git') {
      const baselineTree = turn.snapshot.gitBaselineTree!;
      const afterTree = turn.snapshot.gitAfterTree!;
      const out = await runGit(
        ['diff', '--no-color', '--no-ext-diff', '--unified=3', baselineTree, afterTree, '--', path],
        { cwd: workspacePath, timeoutMs: this.gitTimeoutMs },
      );
      let diff = out.toString('utf8');
      const maxChars = 2_000_000;
      let truncated = false;
      if (diff.length > maxChars) {
        diff = `${diff.slice(0, maxChars)}\n…（Diff 过长已截断）\n`;
        truncated = true;
      }
      return {
        path,
        diff,
        kind: change.kind,
        additions: change.additions ?? 0,
        deletions: change.deletions ?? 0,
        binary: Boolean(change.binary),
        ...(truncated ? { truncated: true } : {}),
      };
    }
    const { baseline, after } = await this.getBaselineAndAfter(workspacePath, turn, path);
    const oldText = baseline ? baseline.toString('utf8') : null;
    const newText = after ? after.toString('utf8') : null;
    const result = createUnifiedDiff(path, oldText, newText);
    return {
      path,
      diff: result.diff,
      kind: change.kind,
      additions: result.additions,
      deletions: result.deletions,
      binary: result.binary,
    };
  }

  private async restoreFile(workspacePath: string, relPath: string, baseline: Buffer | null): Promise<void> {
    const target = safeResolve(workspacePath, relPath);
    if (baseline === null) {
      await rm(target, { force: true });
      return;
    }
    await mkdir(dirname(target), { recursive: true });
    const tmp = `${target}.daxe-rollback-${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, baseline);
      await rename(tmp, target);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /**
   * 一键撤销本轮 AI 修改：只还原「当前内容仍等于本轮结束快照」的文件；
   * 若文件在本轮结束后又被手工修改，则明确报告冲突并跳过（绝不盲目覆盖）。
   */
  async rollbackTurn(
    studioProjectId: string,
    options: { turnId?: string } = {},
  ): Promise<StudioRollbackResult> {
    return this.locked(async () => {
      const turns = this.readTurns(studioProjectId);
      const turn = options.turnId
        ? turns.find((item) => item.id === options.turnId)
        : sortTurns(turns).find((item) => item.status === 'completed' || item.status === 'rolled-back-partial') ??
          sortTurns(turns)[0];
      if (!turn) throw appError('NOT_FOUND', '尚无 AI 修改记录，无法撤销');
      const at = new Date(this.now()).toISOString();
      if (turn.status === 'rolled-back') {
        return {
          ok: true,
          turnId: turn.id,
          at,
          restored: turn.rollback?.restored ?? [],
          deleted: turn.rollback?.deleted ?? [],
          skipped: [],
          conflicts: [],
          message: '本轮 AI 修改已撤销，无需重复操作',
          alreadyRolledBack: true,
          turn,
        };
      }
      if (turn.status === 'open') {
        throw appError('CONFLICT', '本轮 AI 修改尚未结束，请等待完成后再撤销');
      }
      if (turn.status !== 'completed' && turn.status !== 'rolled-back-partial') {
        throw appError('CONFLICT', '本轮 AI 修改未能完成快照，无法安全撤销');
      }
      const workspacePath = this.getTurnWorkspace(turn);
      const restored: string[] = [];
      const deleted: string[] = [];
      const skipped: string[] = [];
      const conflicts: StudioTurnConflict[] = [];
      let snapshotContents: Map<string, { baseline: Buffer | null; after: Buffer | null }>;
      try {
        snapshotContents = await this.loadTurnFileSnapshots(turn, workspacePath);
      } catch (error) {
        throw appError(
          'CONFLICT',
          `读取本轮快照失败，未改动任何文件：${error instanceof Error ? error.message : String(error)}`,
        );
      }

      for (const change of turn.changes) {
        let target: string;
        try {
          target = safeResolve(workspacePath, change.path);
        } catch {
          conflicts.push({
            path: change.path,
            reason: 'invalid-path',
            message: '路径不合法，已跳过',
          });
          continue;
        }
        const snapshot = snapshotContents.get(change.path) ?? { baseline: null, after: null };
        const baseline = snapshot.baseline;
        const after = snapshot.after;

        const current = await this.readWorkspaceFileIfExists(target);
        if (current === 'not-file') {
          conflicts.push({
            path: change.path,
            reason: 'modified-after-turn',
            message: '该路径已被替换为目录或非普通文件，未覆盖',
          });
          continue;
        }
        const baselineMatchesCurrent =
          (baseline === null && current === null) ||
          (baseline !== null && current !== null && baseline.equals(current));
        if (baselineMatchesCurrent) {
          skipped.push(change.path);
          continue;
        }
        const afterMatchesCurrent =
          (after === null && current === null) ||
          (after !== null && current !== null && after.equals(current));
        if (!afterMatchesCurrent) {
          conflicts.push({
            path: change.path,
            reason: 'modified-after-turn',
            message: '本轮 AI 修改完成后该文件又被修改（可能是你的手工改动），已保留现场并跳过；请手动合并',
          });
          continue;
        }
        try {
          await this.restoreFile(workspacePath, change.path, baseline);
          if (baseline === null) deleted.push(change.path);
          else restored.push(change.path);
        } catch (error) {
          conflicts.push({
            path: change.path,
            reason: 'rollback-failed',
            message: `还原失败：${error instanceof Error ? error.message : String(error)}`,
          });
        }
      }

      const ok = conflicts.length === 0;
      const message = ok
        ? restored.length === 0 && deleted.length === 0
          ? '本轮 AI 修改已全部处于基线状态，无需变更'
          : `已撤销本轮 AI 修改：还原 ${restored.length} 个文件，删除 ${deleted.length} 个新增文件`
        : `已还原 ${restored.length} 个文件，另有 ${conflicts.length} 个冲突文件未覆盖，请手动处理`;
      const summary: StudioTurnRollbackSummary = {
        ok,
        at,
        restored: [...restored].sort(),
        deleted: [...deleted].sort(),
        skipped: [...skipped].sort(),
        conflicts,
        message,
      };
      turn.rollback = summary;
      turn.rolledBackAt = at;
      turn.status = ok ? 'rolled-back' : 'rolled-back-partial';
      this.writeTurns(studioProjectId, turns);
      return {
        turnId: turn.id,
        ...summary,
        turn,
      };
    });
  }
}
