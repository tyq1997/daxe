import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { assertCwdAllowed, resolveAgentAccess } from '@daex/core';
import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import { captureDiff, currentBranch, dirtyFiles, git, isGitRepo } from '../../lib/git.ts';
import { parseJson } from '../agents/view.ts';
import type { AgentRecord, ChatProvider } from './native-sessions.ts';

export const chatWorktreeRoot = (dbPath: string): string => join(dirname(dbPath), 'chat-worktrees');

function safeRealpath(target: string): string {
  try {
    return realpathSync.native(target);
  } catch {
    try {
      return realpathSync(target);
    } catch {
      return resolve(target);
    }
  }
}

function normalizeCmp(target: string): string {
  const normalized = normalize(safeRealpath(target)).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isInsideDir(target: string, rootDir: string): boolean {
  try {
    assertCwdAllowed(target, [resolve(rootDir)]);
    return true;
  } catch {
    return false;
  }
}

function gitCommonDir(dir: string): string | null {
  if (!existsSync(dir) || !isGitRepo(dir)) return null;
  const res = git(['rev-parse', '--git-common-dir'], dir);
  if (res.status !== 0 || !res.stdout) return null;
  return normalizeCmp(isAbsolute(res.stdout) ? res.stdout : resolve(dir, res.stdout));
}

function gitMainRoot(dir: string): string | null {
  const list = parseWorktreeList(dir);
  if (list.length > 0) return list[0]!.path;
  const top = git(['rev-parse', '--show-toplevel'], dir);
  return top.status === 0 && top.stdout ? resolve(top.stdout) : null;
}

export function isRegisteredStudioCwd(cwd: string, db?: DbHandle): boolean {
  if (!db || !cwd || !isAbsolute(cwd)) return false;
  const normRequested = normalizeCmp(cwd);
  try {
    const rows = db.sqlite
      .prepare('SELECT workspace_path FROM studio_projects')
      .all() as Array<{ workspace_path?: string }>;
    return rows.some((row) => {
      if (!row.workspace_path) return false;
      const normRow = normalizeCmp(row.workspace_path);
      return normRequested === normRow || normRequested.startsWith(`${normRow}/`);
    });
  } catch {
    return false;
  }
}

export function isAuthorizedChatCwd(
  cwd: string,
  agent: AgentRecord,
  dbPath: string,
  db?: DbHandle,
): boolean {
  if (!cwd || !isAbsolute(cwd)) return false;
  const allowedDirs = resolveAgentAccess(agent.adapterType, parseJson(agent.adapterConfig, {})).allowedDirs ?? [];
  try {
    if (agent.cwd) assertCwdAllowed(cwd, [resolve(agent.cwd)]);
    assertCwdAllowed(cwd, allowedDirs);
    return true;
  } catch {
    // Allow registered Daxe Studio project workspaces and isolated chat worktrees.
  }
  if (isRegisteredStudioCwd(cwd, db)) {
    return true;
  }
  const root = chatWorktreeRoot(dbPath);
  if (!isInsideDir(cwd, root)) return false;
  if (agent.cwd) {
    try {
      assertCwdAllowed(agent.cwd, allowedDirs);
    } catch {
      return false;
    }
    const agentCommon = gitCommonDir(resolve(agent.cwd));
    const targetCommon = gitCommonDir(cwd);
    return Boolean(agentCommon && targetCommon && agentCommon === targetCommon);
  }
  if (allowedDirs.length > 0) {
    const repoRoot = gitMainRoot(cwd);
    if (!repoRoot) return false;
    try {
      assertCwdAllowed(repoRoot, allowedDirs);
    } catch {
      return false;
    }
  }
  return true;
}

export interface ParsedWorktreeEntry {
  path: string;
  branch: string;
  head: string;
  locked: boolean;
  prunable: boolean;
}

export function parseWorktreeList(cwd: string): ParsedWorktreeEntry[] {
  const res = git(['worktree', 'list', '--porcelain'], cwd);
  if (res.status !== 0 || !res.stdout) return [];
  const entries: ParsedWorktreeEntry[] = [];
  let current: ParsedWorktreeEntry | null = null;
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (current) entries.push(current);
      current = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = { path: resolve(line.slice(9).trim()), branch: 'HEAD', head: '', locked: false, prunable: false };
    } else if (current) {
      if (line.startsWith('HEAD ')) current.head = line.slice(5).trim();
      else if (line.startsWith('branch ')) current.branch = line.slice(7).trim().replace(/^refs\/heads\//, '');
      else if (line === 'detached') current.branch = 'HEAD (detached)';
      else if (line === 'locked' || line.startsWith('locked ')) current.locked = true;
      else if (line === 'prunable' || line.startsWith('prunable ')) current.prunable = true;
    }
  }
  if (current) entries.push(current);
  return entries;
}

export interface WorktreeStatusCounts {
  dirtyCount: number;
  modified: number;
  added: number;
  deleted: number;
  files: Array<{ path: string; status: 'M' | 'A' | 'D' | 'R' | '?' }>;
}

export function parseGitStatusCounts(cwd: string): WorktreeStatusCounts {
  const res = git(['status', '--porcelain'], cwd);
  if (res.status !== 0 || !res.stdout) {
    return { dirtyCount: 0, modified: 0, added: 0, deleted: 0, files: [] };
  }
  let modified = 0;
  let added = 0;
  let deleted = 0;
  const files: WorktreeStatusCounts['files'] = [];
  for (const raw of res.stdout.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    // git() 对 stdout 做了整体 .trim()，会导致首行未暂存变更（如 ` M file`）丢失前导空格变成 `M file`。
    const trimmedLeading = raw.length >= 3 && raw[1] === ' ' && raw[2] !== ' ';
    const code = trimmedLeading ? ` ${raw[0]}` : raw.slice(0, 2);
    const filePath = (trimmedLeading ? raw.slice(2) : raw.slice(3)).trim();
    if (code === '??' || code.includes('A')) {
      added += 1;
      files.push({ path: filePath, status: code === '??' ? '?' : 'A' });
    } else if (code.includes('D')) {
      deleted += 1;
      files.push({ path: filePath, status: 'D' });
    } else if (code.includes('R')) {
      modified += 1;
      files.push({ path: filePath, status: 'R' });
    } else {
      modified += 1;
      files.push({ path: filePath, status: 'M' });
    }
  }
  return { dirtyCount: files.length, modified, added, deleted, files };
}

export interface IdleWorktreeItem {
  path: string;
  branch: string;
  dirty: number;
  chatManaged: boolean;
}

export interface WorktreeInspectionResult {
  path: string;
  exists: boolean;
  isGitRepo: boolean;
  isWorktree: boolean;
  repoName: string;
  repoRoot: string | null;
  branch: string;
  dirtyCount: number;
  modified: number;
  added: number;
  deleted: number;
  idleWorktrees: IdleWorktreeItem[];
}

function isPatrolWorktreePath(targetPath: string): boolean {
  return normalizeCmp(targetPath).includes('/patrol-worktrees/');
}

export function inspectChatWorktree(
  targetDir: string,
  dbPath: string,
  activeCwds: ReadonlySet<string>,
): WorktreeInspectionResult {
  const resolved = safeRealpath(targetDir);
  const exists = existsSync(resolved);
  if (!exists || !isGitRepo(resolved)) {
    return {
      path: resolved,
      exists,
      isGitRepo: false,
      isWorktree: false,
      repoName: basename(resolved) || resolved,
      repoRoot: null,
      branch: '',
      dirtyCount: 0,
      modified: 0,
      added: 0,
      deleted: 0,
      idleWorktrees: [],
    };
  }
  const entries = parseWorktreeList(resolved);
  const repoRoot = entries[0]?.path ?? gitMainRoot(resolved) ?? resolved;
  const repoName = basename(repoRoot) || repoRoot;
  const branch = currentBranch(resolved);
  const currentNorm = normalizeCmp(resolved);
  const rootNorm = normalizeCmp(repoRoot);
  const isWorktree = currentNorm !== rootNorm;
  const counts = parseGitStatusCounts(resolved);
  const managedRoot = chatWorktreeRoot(dbPath);
  const normalizedActive = new Set([...activeCwds].map((item) => normalizeCmp(item)));

  const idleWorktrees: IdleWorktreeItem[] = [];
  for (let i = 1; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const entryNorm = normalizeCmp(entry.path);
    if (entryNorm === currentNorm || entryNorm === rootNorm) continue;
    if (entry.locked || entry.prunable || isPatrolWorktreePath(entry.path)) continue;
    if (normalizedActive.has(entryNorm)) continue;
    if (!existsSync(entry.path)) continue;
    if (dirtyFiles(entry.path).length > 0) continue;
    idleWorktrees.push({
      path: entry.path,
      branch: entry.branch,
      dirty: 0,
      chatManaged: isInsideDir(entry.path, managedRoot),
    });
  }

  return {
    path: resolved,
    exists: true,
    isGitRepo: true,
    isWorktree,
    repoName,
    repoRoot,
    branch,
    dirtyCount: counts.dirtyCount,
    modified: counts.modified,
    added: counts.added,
    deleted: counts.deleted,
    idleWorktrees,
  };
}

export function readChatWorktreeDiff(targetDir: string) {
  const resolved = safeRealpath(targetDir);
  if (!existsSync(resolved) || !isGitRepo(resolved)) {
    return {
      path: resolved,
      branch: '',
      isGitRepo: false,
      files: [] as WorktreeStatusCounts['files'],
      diff: '',
      truncated: false,
    };
  }
  const branch = currentBranch(resolved);
  const counts = parseGitStatusCounts(resolved);
  const hasHead = git(['rev-parse', '--verify', '--quiet', 'HEAD'], resolved).status === 0;
  let diff = hasHead ? captureDiff(resolved, 'HEAD') : captureDiff(resolved, '--cached');
  if (!hasHead && !diff) {
    diff = git(['diff'], resolved).stdout;
  }
  const maxLen = 512 * 1024;
  const truncated = diff.length >= maxLen;
  return {
    path: resolved,
    branch,
    isGitRepo: true,
    files: counts.files,
    diff,
    truncated,
  };
}

export function createIsolatedChatWorktree(
  sourceDir: string,
  dbPath: string,
  agentId: string,
  branchInput?: string,
): { path: string; branch: string; repoName: string; repoRoot: string } {
  const resolved = safeRealpath(sourceDir);
  if (!existsSync(resolved) || !isGitRepo(resolved)) {
    throw appError('CONFLICT', '当前工作目录不是 Git 仓库，无法创建隔离 Worktree');
  }
  const entries = parseWorktreeList(resolved);
  const repoRoot = entries[0]?.path ?? gitMainRoot(resolved) ?? resolved;
  const repoName = basename(repoRoot) || repoRoot;
  const safeAgent = agentId.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 48) || 'agent';
  const suffix = `${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
  const branch = branchInput?.trim() || `chat/${suffix}`;
  if (!/^[a-zA-Z0-9._/-]{1,80}$/.test(branch) || branch.includes('..') || branch.startsWith('/')) {
    throw appError('VALIDATION_ERROR', '分支名格式不合法');
  }
  const parent = join(chatWorktreeRoot(dbPath), safeAgent);
  mkdirSync(parent, { recursive: true });
  const targetPath = join(parent, `${repoName.replace(/[^a-zA-Z0-9._-]+/g, '-')}-${suffix}`);
  const existsBranch = git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repoRoot).status === 0;
  const args = existsBranch
    ? ['worktree', 'add', targetPath, branch]
    : ['worktree', 'add', '-b', branch, targetPath, 'HEAD'];
  const created = git(args, repoRoot);
  if (created.status !== 0) {
    throw appError('CONFLICT', `创建隔离 Worktree 失败：${created.stderr || created.stdout || 'git worktree add 失败'}`);
  }
  return { path: safeRealpath(targetPath), branch, repoName, repoRoot };
}

export function cleanupIdleChatWorktrees(
  paths: readonly string[],
  currentDir: string,
  dbPath: string,
  activeCwds: ReadonlySet<string>,
): { removed: string[]; skipped: Array<{ path: string; reason: string }> } {
  const resolved = safeRealpath(currentDir);
  if (!existsSync(resolved) || !isGitRepo(resolved)) {
    return { removed: [], skipped: paths.map((p) => ({ path: p, reason: '当前目录不是 Git 仓库' })) };
  }
  const entries = parseWorktreeList(resolved);
  const repoRoot = entries[0]?.path ?? gitMainRoot(resolved) ?? resolved;
  const rootNorm = normalizeCmp(repoRoot);
  const currentNorm = normalizeCmp(resolved);
  const normalizedActive = new Set([...activeCwds].map((item) => normalizeCmp(item)));
  const entryMap = new Map(entries.slice(1).map((entry) => [normalizeCmp(entry.path), entry]));

  const removed: string[] = [];
  const skipped: Array<{ path: string; reason: string }> = [];
  for (const candidate of paths) {
    const norm = normalizeCmp(candidate);
    const entry = entryMap.get(norm);
    if (!entry || norm === rootNorm) {
      skipped.push({ path: candidate, reason: '不是可清理的关联 Worktree' });
      continue;
    }
    if (norm === currentNorm) {
      skipped.push({ path: candidate, reason: '当前会话正在使用该目录' });
      continue;
    }
    if (isPatrolWorktreePath(entry.path)) {
      skipped.push({ path: candidate, reason: '轮巡专用 Worktree 禁止在此清理' });
      continue;
    }
    if (entry.locked) {
      skipped.push({ path: candidate, reason: 'Worktree 已被锁定' });
      continue;
    }
    if (normalizedActive.has(norm)) {
      skipped.push({ path: candidate, reason: '该目录存在活跃运行中的会话或任务' });
      continue;
    }
    if (existsSync(entry.path) && dirtyFiles(entry.path).length > 0) {
      skipped.push({ path: candidate, reason: '存在未提交变更，已跳过清理' });
      continue;
    }
    const res = git(['worktree', 'remove', entry.path], repoRoot);
    if (res.status !== 0) {
      skipped.push({ path: candidate, reason: res.stderr || res.stdout || '移除失败' });
      continue;
    }
    removed.push(entry.path);
  }
  git(['worktree', 'prune'], repoRoot);
  return { removed, skipped };
}

export function openDirectoryInExplorer(targetDir: string): void {
  const resolved = safeRealpath(targetDir);
  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
    throw appError('NOT_FOUND', '目标目录不存在');
  }
  const cmd = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const child = spawn(cmd, [resolved], {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();
}

const Id = z.string().trim().min(1).max(160);
const PathInput = z.string().trim().min(1).max(1024);

export function registerChatWorktreeRoutes(
  app: FastifyInstance,
  deps: {
    prefix: string;
    source(request: FastifyRequest): { agent: AgentRecord; id?: string };
    provider(agent: AgentRecord, cwd?: string): ChatProvider | null;
    db(): DbHandle;
    activeTurnCwds(): ReadonlySet<string>;
    openDirectory?: (dir: string) => void;
  },
): void {
  const collectActiveCwds = (): Set<string> => {
    const result = new Set<string>(deps.activeTurnCwds());
    try {
      const sqlite = deps.db().sqlite;
      const rows = sqlite
        .prepare("SELECT worktree FROM patrol_tasks WHERE worktree IS NOT NULL AND phase IN ('running', 'verifying', 'merging')")
        .all() as Array<{ worktree: string }>;
      for (const row of rows) {
        if (row.worktree) result.add(row.worktree);
      }
    } catch {
      // 表在极简测试库中可能不存在，忽略
    }
    return result;
  };

  const resolveTargetCwd = async (
    agent: AgentRecord,
    sessionId?: string,
    cwdInput?: string,
  ): Promise<string> => {
    const db = deps.db();
    const dbPath = db.path;
    if (cwdInput) {
      if (!isAuthorizedChatCwd(cwdInput, agent, dbPath, db)) {
        throw appError('FORBIDDEN', '工作目录超出智能体的授权范围');
      }
      return cwdInput;
    }
    if (sessionId) {
      const provider = deps.provider(agent);
      if (provider) {
        const snapshot = await provider.read(sessionId).catch(() => undefined);
        if (snapshot?.session.cwd) {
          if (!isAuthorizedChatCwd(snapshot.session.cwd, agent, dbPath, db)) {
            throw appError('FORBIDDEN', '工作目录超出智能体的授权范围');
          }
          return snapshot.session.cwd;
        }
      }
    }
    return agent.cwd?.trim() || join(dirname(dbPath), 'agent-chat');
  };

  app.get(`${deps.prefix}/worktree`, async (request, reply) => {
    const { agent } = deps.source(request);
    const query = z.object({ sessionId: Id.optional(), cwd: PathInput.optional() }).safeParse(request.query);
    if (!query.success) throw appError('VALIDATION_ERROR', '无效的工作目录查询参数');
    const targetDir = await resolveTargetCwd(agent, query.data.sessionId, query.data.cwd);
    const info = inspectChatWorktree(targetDir, deps.db().path, collectActiveCwds());
    return reply.header('cache-control', 'no-store').send(info);
  });

  app.get(`${deps.prefix}/worktree/diff`, async (request, reply) => {
    const { agent } = deps.source(request);
    const query = z.object({ sessionId: Id.optional(), cwd: PathInput.optional() }).safeParse(request.query);
    if (!query.success) throw appError('VALIDATION_ERROR', '无效的 Diff 查询参数');
    const targetDir = await resolveTargetCwd(agent, query.data.sessionId, query.data.cwd);
    const diff = readChatWorktreeDiff(targetDir);
    return reply.header('cache-control', 'no-store').send(diff);
  });

  app.post(`${deps.prefix}/worktree`, async (request, reply) => {
    const { agent } = deps.source(request);
    const body = z
      .object({
        sessionId: Id.optional(),
        cwd: PathInput.optional(),
        branch: z.string().trim().min(1).max(80).optional(),
      })
      .strict()
      .safeParse(request.body ?? {});
    if (!body.success) throw appError('VALIDATION_ERROR', '无效的创建 Worktree 参数');
    const targetDir = await resolveTargetCwd(agent, body.data.sessionId, body.data.cwd);
    const created = createIsolatedChatWorktree(targetDir, deps.db().path, agent.id, body.data.branch);
    return reply.status(201).header('cache-control', 'no-store').send(created);
  });

  app.post(`${deps.prefix}/worktree/open`, async (request) => {
    const { agent } = deps.source(request);
    const body = z.object({ sessionId: Id.optional(), cwd: PathInput.optional() }).strict().safeParse(request.body ?? {});
    if (!body.success) throw appError('VALIDATION_ERROR', '无效的目录打开参数');
    const targetDir = await resolveTargetCwd(agent, body.data.sessionId, body.data.cwd);
    (deps.openDirectory ?? openDirectoryInExplorer)(targetDir);
    return { ok: true, path: safeRealpath(targetDir) };
  });

  app.post(`${deps.prefix}/worktree/cleanup`, async (request) => {
    const { agent } = deps.source(request);
    const body = z
      .object({
        paths: z.array(PathInput).min(1).max(50),
        sessionId: Id.optional(),
        cwd: PathInput.optional(),
      })
      .strict()
      .safeParse(request.body ?? {});
    if (!body.success) throw appError('VALIDATION_ERROR', '请提供待清理的空闲 Worktree 路径');
    const targetDir = await resolveTargetCwd(agent, body.data.sessionId, body.data.cwd);
    return cleanupIdleChatWorktrees(body.data.paths, targetDir, deps.db().path, collectActiveCwds());
  });
}
