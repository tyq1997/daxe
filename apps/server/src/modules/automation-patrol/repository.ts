import { cloneTransport } from './clone-transport.ts';
import { managedCheckout, ProtectedCheckout } from './managed-checkout.ts';
import { mergeInProgress, withMergeSlot, type MergePriority } from './merge-queue.ts';
import { setTimeout as wait } from 'node:timers/promises';
import { classifyFailure } from './recovery.ts';
import { isStorageFull, storageFullSuggestion, verificationStorageFull } from './storage.ts';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { release as osRelease } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { FailureCode } from './contracts.ts';
import { MAX_HANDOFF_UNCOMMITTED_FILES, sanitizeText, type WorktreeInspection } from './handoff.ts';
import {
  defaultVerificationCacheDir, runCachedVerification, verificationCacheDisabled, verificationCacheKey,
  type VerificationCacheReport, type VerificationFingerprint,
} from './verification-cache.ts';

export type VerifyMerged = (path: string, base: string, signal?: AbortSignal) => Promise<unknown>;

export function installFailureDetail(failure: {
  stdout?: string; stderr?: string; code?: string | number; signal?: string | null; message?: string;
}) {
  const output = [failure.stdout, failure.stderr].filter(Boolean).join('\n').trim();
  const message = failure.message?.split(/\r?\n/, 1)[0]?.trim();
  const exit = [failure.code != null ? 'code=' + failure.code : '', failure.signal ? 'signal=' + failure.signal : '']
    .filter(Boolean).join(', ');
  return [output, message && !output.includes(message) && !message.startsWith('Command failed:') ? message : '',
    exit ? '进程退出（' + exit + '）' : ''].filter(Boolean).join('\n');
}

const execute = promisify(execFile);
const sha = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
let gitProgram: Promise<string> | undefined;

export class PatrolMergeConflict extends Error {
  readonly base: string;
  readonly files: string[];
  constructor(base: string, files: string[]) {
    super('合并冲突：' + files.join('、'));
    this.base = base;
    this.files = files;
  }
}

export class PatrolMergeTestFailure extends Error {
  /** UI messages are truncated before the actual assertion in a long test run. */
  readonly diagnosticOutput?: string;
  readonly failedFiles?: string[];
  readonly base: string;
  /** 实际执行的工具链命令与阶段，供基线对照使用同一口径。 */
  readonly command?: string;
  readonly stage?: 'install' | 'verify' | 'unknown';
  constructor(base: string, detail: string, options: { diagnosticOutput?: string; failedFiles?: string[]; command?: string; stage?: 'install' | 'verify' | 'unknown' } = {}) {
    super(detail);
    this.base = base;
    this.command = options.command;
    this.failedFiles = options.failedFiles;
    this.diagnosticOutput = options.diagnosticOutput;
    this.stage = options.stage;
  }
}
export class PatrolBlock extends Error {
  readonly suggestion: string;
  /** 已知失败分类时直接沿用，避免“线路冷却”这类文案被泛化匹配成 unknown。 */
  readonly failureCode?: FailureCode;
  readonly retryAfterMs?: number;
  constructor(reason: string, suggestion: string, detail: { failureCode?: FailureCode; retryAfterMs?: number } = {}) {
    super(reason);
    this.suggestion = suggestion;
    this.failureCode = detail.failureCode;
    this.retryAfterMs = detail.retryAfterMs;
  }
}

async function locateGit(): Promise<string | undefined> {
  const candidates = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'],
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs')]
    .flatMap((path) => path ? [join(path, 'Git', 'cmd', 'git.exe')] : []);
  for (const binary of ['git', ...candidates]) {
    if (await execute(binary, ['--version'], { windowsHide: true, timeout: 5000 }).then(() => true, () => false)) return binary;
  }
}

async function requireGit() {
  const present = await locateGit();
  if (present) return present;
  if (process.platform !== 'win32') throw new PatrolBlock('本机缺少 Git', '安装系统的 Git 软件包后提交恢复说明。');
  try {
    await execute('winget', ['install', '--id', 'Git.Git', '--exact', '--source', 'winget', '--silent',
      '--disable-interactivity', '--accept-source-agreements', '--accept-package-agreements'],
    { timeout: 5 * 60_000, windowsHide: true });
  } catch {
    const installed = await locateGit();
    if (installed) return installed;
    throw new PatrolBlock('Windows 无法自动安装 Git', '检查应用安装程序和 WinGet 是否可用，或完成 Git for Windows 安装后重试。');
  }
  const installed = await locateGit();
  if (!installed) throw new PatrolBlock('Git 安装后未找到命令', '重新打开 Daxe 或检查 Git 安装位置。');
  return installed;
}

export function ensurePatrolGit() {
  return gitProgram ??= requireGit().catch((error) => { gitProgram = undefined; throw error; });
}

/** Only retry idempotent transport steps. A push needs a remote read-back first. */
export async function retryTransport<T>(run: () => Promise<T>, signal?: AbortSignal,
  pause: (ms: number) => Promise<void> = (ms) => wait(ms, undefined, { signal })) {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try { return await run(); }
    catch (error) {
      signal?.throwIfAborted();
      if (attempt >= 2 || classifyFailure(error).code !== 'network-transient') throw error;
      await pause(attempt === 0 ? 1500 : 4500);
    }
  }
}

// Multiple worktrees may inspect HEAD, status and remotes at the same time.
// On Windows each Git wrapper launches further processes, exhausting commit
// space well before physical RAM is full. Bound the fan-out, not the patrol.
const gitWaiters: Array<() => void> = [];
let gitRunning = 0;
async function git(cwd: string, ...args: string[]) {
  if (process.platform !== 'win32') return gitOnce(cwd, args);
  if (gitRunning >= 3) await new Promise<void>(resolve => gitWaiters.push(resolve));
  else gitRunning++;
  try {
    return await gitOnce(cwd, args);
  } finally {
    const next = gitWaiters.shift();
    if (next) next();
    else gitRunning--;
  }
}

async function gitOnce(cwd: string, args: string[]) {
  const binary = await ensurePatrolGit();
  try {
    const gitArgs = process.platform === 'win32' ? ['-c', 'core.longpaths=true', ...args] : args;
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' };
    if (args[0] === 'clone') return await cloneTransport(binary, gitArgs, cwd, env);
    const launch = () => execute(binary, gitArgs, {
      cwd, timeout: args[0] === 'fsck' ? 180_000 : 45_000, windowsHide: true, maxBuffer: 2 * 1024 * 1024, env,
    });
    const result = await launch().catch(async (error: NodeJS.ErrnoException & { stderr?: string }) => {
      // A push, checkout or merge may already have modified state. Retry only reads and fetch.
      if ((args[0] === 'remote' && args[1] !== 'get-url') ||
          !['fetch', 'remote', 'rev-parse', 'rev-list', 'status', 'show', 'diff', 'ls-files', 'merge-base', '--no-optional-locks'].includes(args[0] ?? '') ||
          !(/^(?:EAGAIN|ENOMEM)$/.test(error.code ?? '') ||
            /^(?:error launching git:|error: cannot spawn git:)/im.test(error.stderr ?? ''))) throw error;
      await wait(1200);
      return launch();
    });
    return result.stdout.trim();
  } catch (error) {
    const e = error as { stderr?: unknown; stdout?: unknown; message?: unknown; code?: unknown; signal?: unknown; killed?: unknown };
    const stderr = String(e?.stderr ?? '');
    // 有的失败（进程被信号终止、spawn 层错误、超时 kill）三者都可能为空；
    // 丢了细节既查不出原因，也会让网络故障退化成 unknown 白耗返修次数。
    const raw = e.killed ? 'Git 网络或本机操作超时' : stderr.trim() || String(e?.message ?? '').trim() || String(e?.stdout ?? '').trim() ||
      `无输出（code=${String(e?.code ?? '-')} signal=${String(e?.signal ?? '-')} killed=${String(e?.killed ?? '-')}）`;
    const detail = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)[0]?.slice(0, 200);
    const reason = `Git 操作失败（${args[0]}）${detail ? `：${detail}` : ''}`;
    if (isStorageFull(error)) throw new PatrolBlock(reason, storageFullSuggestion, { failureCode: 'storage-full' });
    const failure = classifyFailure(reason);
    if (failure.code !== 'unknown') throw new PatrolBlock(reason, failure.suggestion, { failureCode: failure.code });
    throw new PatrolBlock(reason, '检查仓库目录、origin/dev、授权或合并冲突，然后提交处理说明。');
  }
}

function networkAddress(value: string) {
  // eslint-disable-next-line no-control-regex -- reject control characters in user-supplied remotes
  if (/[\x00-\x20\x7f]/.test(value)) return;
  if (/^[\w.-]+@[\w.-]+:[\w./~-]+$/.test(value)) return value;
  try {
    const url = new URL(value);
    if (!['https:', 'http:', 'ssh:'].includes(url.protocol) || url.password || url.search || url.hash ||
        (url.protocol !== 'ssh:' && url.username) || url.hostname.startsWith('-') || url.pathname === '/') return;
    return value;
  } catch { return; }
}

export function repositoryOptionsIn(text: string | null | undefined) {
  const labeled = new Set<string>();
  const label = /^\s*(?:[-*]\s+)?(?:\*\*|__)?(?:Git\s*)?(?:代码)?(?:仓库(?:地址|链接)?|repository|repo)(?:\s*(?:URL|地址))?(?:\*\*|__)?\s*[:：]\s*(?:\*\*|__)?\s*(?:\[[^\]]*\]\()?[`<]?([^\s`>)（）。，；、]+)[`>)]?/gim;
  for (const match of (text ?? '').matchAll(label)) {
    const value = match[1]?.replace(/[。；，.,;]+$/, '') ?? '';
    const accepted = networkAddress(value);
    if (accepted) labeled.add(accepted);
  }
  const candidates = new Set(labeled);
  for (const match of (text ?? '').matchAll(/(?:https?|ssh):\/\/[^\s<>"'`\])（）。，；、]+/gi)) {
    const value = match[0].replace(/[.,;]+$/, '');
    const accepted = networkAddress(value);
    if (accepted && (/\.git$/i.test(accepted) ||
      /^https?:\/\/(?:github\.com|gitee\.com|gitlab\.com)\/[^/]+\/[^/#?]+\/?$/i.test(accepted))) candidates.add(accepted);
  }
  return { candidates: [...candidates], preferred: labeled.size ? [...labeled] : [...candidates] };
}

export function repositoriesIn(text: string | null | undefined) {
  return repositoryOptionsIn(text).preferred;
}

function protectedRepository(reason: string) {
  return new PatrolBlock('仓库保护已生效，' + reason, '请核对项目绑定、工作树及 origin。原文件已保留，确认无误后重新检测。',
    { failureCode: 'repository-protected' });
}

export async function provisionRepository(address: string | undefined, workspace: string, projectKey: string,
  report: (detail: string) => void = () => {}, pinned?: string) {
  let remote = address && networkAddress(address);
  if (address && !remote) {
    const explicit = isAbsolute(address) && !/[\0\r\n]/.test(address) && await stat(address).catch(() => undefined);
    if (!explicit || !explicit.isDirectory()) {
      throw new PatrolBlock('仓库地址无效或目录不存在', '填写 HTTPS、SSH 仓库地址或有效的本机 Git 仓库绝对路径。');
    }
    const directory = await realpath(address);
    await ensurePatrolGit();
    const bare = await git(directory, 'rev-parse', '--is-bare-repository').catch(() => '');
    if (bare === 'true') remote = directory;
    else {
      const top = await git(directory, 'rev-parse', '--show-toplevel').catch(() => '');
      if (top) {
        const canonical = await realpath(top);
        if (pinned && resolve(pinned) !== canonical) throw protectedRepository('本地仓库路径已变化');
        return canonical;
      }
      if (pinned) throw protectedRepository('原工作树对应的本地仓库无法读取');
      workspace = directory;
    }
  }
  await ensurePatrolGit();
  const key = createHash('sha256').update(projectKey).digest('hex').slice(0, 12);
  const folder = join(workspace, 'daxe-projects');
  const path = join(folder, 'project-' + key);
  await mkdir(folder, { recursive: true });
  if (remote) {
    const checkout = path + '-' + createHash('sha256').update(remote).digest('hex').slice(0, 8);
    if (pinned && resolve(checkout) !== resolve(pinned)) throw protectedRepository('当前工作树与配置的仓库不同');
    try {
      return await managedCheckout(git, checkout, remote, report);
    } catch (error) {
      if (error instanceof ProtectedCheckout) throw protectedRepository(error.message);
      throw error;
    }
  }

  if (pinned && resolve(path) !== resolve(pinned)) throw protectedRepository('当前工作树与本地仓库不同');
  const localRemote = path + '.git';
  await mkdir(path, { recursive: true });
  if (!await stat(join(path, '.git')).catch(() => undefined)) {
    if ((await readdir(path)).length) throw new PatrolBlock('项目工作目录已有文件', '选择已有仓库，或将这些文件移到独立目录后重试。');
    await git(path, 'init', '--initial-branch=dev');
  }
  if (!await git(path, 'rev-parse', '--verify', 'refs/heads/dev').catch(() => '')) {
    const initialized = await git(path, 'symbolic-ref', '--short', 'HEAD');
    if (initialized !== 'dev' || (await git(path, 'status', '--porcelain'))) throw new Error('待初始化仓库含有其他工作');
    await git(path, '-c', 'user.name=Daxe Automation', '-c', 'user.email=automation@daxe.local',
      'commit', '--allow-empty', '-m', 'Initialize Daxe project');
  }
  if (!await stat(localRemote).catch(() => undefined)) await git(folder, 'init', '--bare', '--initial-branch=dev', localRemote);
  const existing = await git(path, 'remote', 'get-url', 'origin').catch(() => '');
  if (existing && resolve(existing) !== resolve(localRemote)) throw new Error('这个项目已绑定到其他仓库地址');
  if (!existing) await git(path, 'remote', 'add', 'origin', localRemote);
  if (!await git(localRemote, 'rev-parse', '--verify', 'refs/heads/dev').catch(() => '')) {
    await git(path, 'push', 'origin', 'refs/heads/dev:refs/heads/dev');
  }
  return path;
}

async function commit(cwd: string, ref: string) {
  const result = await git(cwd, 'rev-parse', '--verify', ref + '^{commit}');
  if (!sha.test(result)) throw new Error('Git 未返回完整提交 SHA');
  return result;
}

export async function contains(cwd: string, ancestor: string, descendant: string) {
  if (!sha.test(ancestor) || !sha.test(descendant)) return false;
  return await git(cwd, 'merge-base', ancestor, descendant) === ancestor;
}

export async function importCommit(repo: string, source: string, commit: string) {
  if (!sha.test(commit) || !isAbsolute(source)) return false;
  const present = async () => await git(repo, 'cat-file', '-e', commit + '^{commit}').then(() => true, () => false);
  if (await present()) return false;
  const ref = 'refs/daxe/patrol-recovery/' + commit.slice(0, 12);
  try {
    await git(repo, 'fetch', '--no-tags', '--no-write-fetch-head', '--', source, `${commit}:${ref}`);
  } catch (error) {
    throw new PatrolBlock(`交付提交不在项目仓库，且无法从隔离目录取回：${error instanceof Error ? error.message : String(error)}`,
      '核对隔离目录是否仍包含该提交，必要时让原会话重新提交并报告完整 SHA。');
  }
  if (!await present()) throw new PatrolBlock('交付提交取回后仍不可见', '检查项目仓库的对象库与 Windows 长路径配置。');
  return true;
}

const fetching = new Map<string, Promise<string>>();
export function fetchDev(repo: string) {
  const pending = fetching.get(repo);
  if (pending) return pending;
  const request = fetchDevOnce(repo).finally(() => fetching.delete(repo));
  fetching.set(repo, request);
  return request;
}

async function fetchDevOnce(repo: string) {
  if (!isAbsolute(repo)) throw new PatrolBlock('项目尚未配置本机仓库', '在自动派单中填写该项目的 Git 仓库绝对路径。');
  const [source, destination] = await Promise.all([
    git(repo, 'remote', 'get-url', 'origin'), git(repo, 'remote', 'get-url', '--push', 'origin'),
  ]);
  if (!source || source !== destination) throw new PatrolBlock('origin 的读取和推送地址不一致', '核对这个项目的远端配置。');
  await retryTransport(() => git(repo, 'fetch', '--no-tags', 'origin', '+refs/heads/dev:refs/remotes/origin/dev'));
  return commit(repo, 'refs/remotes/origin/dev');
}

export async function remoteOriginUrl(repo: string): Promise<string | undefined> {
  try {
    // Read the configured URL, not `remote get-url`: the latter applies
    // url.<base>.insteadOf rewrites and would leak this host's local mirror
    // path into the remote bridge payload. `git config --get` returns the raw
    // original URL.
    const url = (await git(repo, 'config', '--get', 'remote.origin.url')).trim();
    return /^https?:\/\/|^ssh:\/\/|^git@/i.test(url) ? url : undefined;
  } catch {
    return undefined;
  }
}

export async function fetchRemoteDelivery(
  repo: string,
  directory: string,
  branch: string,
  base: string,
): Promise<string | undefined> {
  const safeBranch = branch.replace(/^refs\/heads\//, '').trim();
  if (!safeBranch || !/^[\w./-]+$/.test(safeBranch)) return undefined;
  const localRef = `refs/remotes/origin/${safeBranch}`;
  try {
    await retryTransport(() => git(repo, 'fetch', '--no-tags', 'origin', `+refs/heads/${safeBranch}:${localRef}`));
  } catch {
    return undefined;
  }
  const head = await commit(repo, localRef).catch(() => undefined);
  if (!head || head === base) return undefined;
  // 把远端交付分支同步到本机隔离 worktree，后续 deliverySha / importCommit / mergeDev 可无缝衔接。
  if (isAbsolute(directory)) {
    await git(directory, 'checkout', '--detach', head).catch(() => undefined);
  }
  return head;
}

export async function deleteRemoteBranch(repo: string, branch: string): Promise<void> {
  const safeBranch = branch.replace(/^refs\/heads\//, '').trim();
  if (!safeBranch || !/^patrol\/[\w.-]+$/.test(safeBranch)) return;
  await git(repo, 'push', 'origin', `:refs/heads/${safeBranch}`).catch(() => undefined);
}

async function commonDirectory(cwd: string) {
  return realpath(resolve(cwd, await git(cwd, 'rev-parse', '--git-common-dir')));
}

export async function sameRepository(left: string, right: string) {
  try {
    return await commonDirectory(left) === await commonDirectory(right);
  } catch {
    return false;
  }
}

export async function preparePatrolWorktree(root: string, repo: string, key: string, base: string) {
  await mkdir(root, { recursive: true });
  const path = join(root, createHash('sha256').update(key).digest('hex').slice(0, 24));
  if (!await stat(path).catch(() => undefined)) await git(repo, 'worktree', 'add', '--detach', path, base);
  if (!await sameRepository(repo, path)) {
    throw new PatrolBlock('任务工作目录指向其他仓库', '检查该事项的隔离工作目录与项目仓库。');
  }
  return path;
}

// Only trees created by this process can be reused. Never discover or clean a
// task directory by name. Clean idle scratch trees are pooled per repository so
// merge verification and baseline diagnosis share installed node_modules safely.
type Scratch = { root: string; repo: string; path: string; canonical: string; deps?: string; ready?: string; timer?: NodeJS.Timeout };
const idleTrees = new Map<string, Scratch[]>();
const activeTrees = new Map<string, Scratch>();

async function owned(tree: Scratch) {
  return await realpath(tree.path).catch(() => '') === tree.canonical &&
    await sameRepository(tree.repo, tree.path) &&
    await git(tree.path, 'rev-parse', '--abbrev-ref', 'HEAD').catch(() => '') === 'HEAD' &&
    await git(tree.path, 'rev-parse', '--show-prefix').catch(() => 'unknown') === '';
}

async function retire(tree: Scratch) {
  if (!await owned(tree)) return;
  await git(tree.repo, 'worktree', 'remove', tree.path).catch(() => undefined);
  await rmdir(dirname(tree.path)).catch(() => undefined);
}

async function borrowTree(repo: string, root: string, base: string, lane: string) {
  const key = JSON.stringify([resolve(root), resolve(repo)]);
  const pool = idleTrees.get(key);
  while (pool?.length) {
    const idle = pool.pop()!;
    if (!pool.length) idleTrees.delete(key);
    clearTimeout(idle.timer);
    if (await owned(idle) && await git(idle.path, 'status', '--porcelain', '--untracked-files=normal').catch(() => 'dirty') === '') {
      try {
        // Remove ignored build output only, while retaining root & workspace node_modules.
        await git(idle.path, 'clean', '-fdx', '-e', 'node_modules/');
        await git(idle.path, 'checkout', '--detach', base);
        activeTrees.set(idle.path, idle);
        return { key, tree: idle };
      } catch { /* fall back to retiring and creating an independent checkout */ }
    }
    await retire(idle);
  }
  await mkdir(root, { recursive: true });
  const folder = await mkdtemp(join(root, lane + '-'));
  const path = join(folder, 'git');
  try {
    await git(repo, 'worktree', 'add', '--detach', path, base);
    const tree: Scratch = { root: resolve(root), repo, path, canonical: await realpath(path) };
    activeTrees.set(path, tree);
    return { key, tree };
  } catch (error) {
    await rmdir(folder).catch(() => undefined);
    throw error;
  }
}

async function releaseTree({ key, tree }: { key: string; tree: Scratch }) {
  activeTrees.delete(tree.path);
  const pool = idleTrees.get(key) ?? [];
  if (!tree.ready || !await owned(tree) ||
      await git(tree.path, 'status', '--porcelain').catch(() => 'dirty') !== '' || pool.length >= 2) {
    await retire(tree);
    return;
  }
  pool.push(tree);
  idleTrees.set(key, pool);
  tree.timer = setTimeout(() => {
    const current = idleTrees.get(key);
    const index = current?.indexOf(tree) ?? -1;
    if (index === -1 || !current) return;
    current.splice(index, 1);
    if (!current.length) idleTrees.delete(key);
    void retire(tree);
  }, 45 * 60_000);
  tree.timer.unref();
}

export async function closeVerificationTrees(root: string) {
  for (const [key, pool] of [...idleTrees]) {
    const kept: Scratch[] = [];
    for (const tree of pool) {
      if (tree.root !== resolve(root)) { kept.push(tree); continue; }
      clearTimeout(tree.timer);
      await retire(tree);
    }
    if (kept.length) idleTrees.set(key, kept);
    else idleTrees.delete(key);
  }
}

/**
 * 清理此前崩溃或强杀遗留的验证临时工作树（仅限 integrate-* / diagnose-* 前缀），
 * 绝不触碰 24 位十六进制命名的事项执行工作树。
 */
export async function pruneStaleVerificationTrees(root: string, maxAgeMs = 2 * 60 * 60_000, now = Date.now()) {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const live = new Set<string>();
  for (const tree of activeTrees.values()) live.add(dirname(tree.path));
  for (const pool of idleTrees.values()) for (const tree of pool) live.add(dirname(tree.path));
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^(?:integrate|diagnose)-/.test(entry.name)) continue;
    const folder = join(root, entry.name);
    if (live.has(folder)) continue;
    const info = await stat(folder).catch(() => undefined);
    if (!info || now - info.mtimeMs < maxAgeMs) continue;
    const gitPath = join(folder, 'git');
    const common = await git(gitPath, 'rev-parse', '--git-common-dir').catch(() => '');
    if (common) {
      const repoRoot = dirname(resolve(gitPath, common));
      await git(repoRoot, 'worktree', 'remove', '--force', gitPath).catch(() => undefined);
    }
    await rm(folder, { recursive: true, force: true }).catch(() => undefined);
    if (!await stat(folder).catch(() => undefined)) removed++;
  }
  return removed;
}

export async function withRepositoryWorktree<T>(repo: string, root: string, base: string,
  action: (path: string) => Promise<T>) {
  const slot = await borrowTree(repo, root, base, 'diagnose');
  try { return await action(slot.tree.path); }
  finally { await releaseTree(slot); }
}

export async function deliverySha(path: string, against: string) {
  const status = await git(path, 'status', '--porcelain');
  const head = await commit(path, 'HEAD');
  if (status || head === against) {
    throw new PatrolBlock('未找到干净且包含改动的交付提交', '让原会话提交改动和测试结果，确认工作目录干净后再恢复。');
  }
  return head;
}

/** 读取 HEAD，不要求工作树干净；用于用户取消时保留“已有本地提交”的证据。 */
export async function headCommit(path: string) {
  return await commit(path, 'HEAD').catch(() => undefined);
}

/** 只读解析任意引用为完整提交 SHA，供交付查询复用同一套 Git 定位逻辑。 */
export async function revParse(path: string, ref: string) {
  return await commit(path, ref);
}

/**
 * TAN-11167：只读检查原工作树的分支、实际 HEAD、未提交文件清单以及相对基线是否有真实改动。
 * 绝不执行 reset / checkout / clean / commit，也不读取任何文件内容或凭据。
 */
export async function inspectWorktree(directory: string, base?: string): Promise<WorktreeInspection> {
  const exists = await stat(directory).then((info) => info.isDirectory()).catch(() => false);
  if (!exists) {
    return { exists: false, directory, dirty: false, uncommittedFiles: [], error: '原工作树目录不存在' };
  }
  try {
    const [rawStatus, head] = await Promise.all([
      git(directory, 'status', '--porcelain', '-b'),
      commit(directory, 'HEAD').catch(() => undefined),
    ]);
    const allLines = rawStatus.split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line.length > 0);
    let branch = 'HEAD (detached)';
    const statusLines: string[] = [];
    for (const line of allLines) {
      if (line.startsWith('## ')) {
        const header = line.slice(3).trim();
        if (header && !header.startsWith('HEAD (no branch)') && !header.startsWith('No commits yet')) {
          branch = header.split('...')[0]?.trim() || branch;
        }
        continue;
      }
      statusLines.push(line);
    }
    const truncated = statusLines.length > MAX_HANDOFF_UNCOMMITTED_FILES
      ? statusLines.length - MAX_HANDOFF_UNCOMMITTED_FILES
      : undefined;
    const uncommittedFiles = statusLines
      .slice(0, MAX_HANDOFF_UNCOMMITTED_FILES)
      .map((line) => sanitizeText(line, 300));
    const baseContained = base && head ? await contains(directory, base, head).catch(() => false) : undefined;
    let changedFilesCount: number | undefined;
    if (base && head && head !== base && baseContained) {
      const diff = await git(directory, 'diff', '--name-only', base, head).catch(() => '');
      changedFilesCount = diff.split(/\r?\n/).filter(Boolean).length;
    }
    const hasLocalCommit = Boolean(head && (!base || (head !== base && baseContained)));
    return {
      exists: true,
      directory,
      branch,
      ...(head ? { head } : {}),
      dirty: statusLines.length > 0,
      uncommittedFiles,
      ...(truncated ? { uncommittedTruncated: truncated } : {}),
      ...(baseContained === undefined ? {} : { baseContained }),
      hasLocalCommit,
      ...(changedFilesCount === undefined ? {} : { changedFilesCount }),
    };
  } catch (error) {
    return {
      exists: true,
      directory,
      dirty: false,
      uncommittedFiles: [],
      error: sanitizeText(error instanceof Error ? error.message : String(error), 400),
    };
  }
}

/**
 * 工作树指纹：HEAD + git status + index mtime。
 * 只有指纹变化才算有效工具进展；同一状态的反复采样不能续期。
 */
export async function worktreeStamp(path: string) {
  try {
    const [status, head, indexPath] = await Promise.all([
      // A status probe may refresh index metadata unless optional locks are disabled.
      git(path, '--no-optional-locks', 'status', '--porcelain'),
      commit(path, 'HEAD'),
      git(path, 'rev-parse', '--git-path', 'index'),
    ]);
    const index = await stat(resolve(path, indexPath)).then((value) => value.mtimeMs).catch(() => 0);
    return { key: createHash('sha256').update(JSON.stringify([status, head, index])).digest('hex'), changedAt: index };
  } catch {
    return undefined;
  }
}

/** 同一远端（或同一本机 bare 仓库）的稳定身份，用于合并串行与诊断缓存。 */
export async function repositoryKey(repo: string) {
  const remote = await git(repo, 'remote', 'get-url', '--push', 'origin');
  const url = /^(?:[^@/]+@)?([\w.-]+):(.+)$/.exec(remote);
  if (url && !isAbsolute(remote) && !remote.includes('://')) return url[1]!.toLowerCase() + '/' + url[2]!.replace(/^\/|\.git$|\/$/g, '');
  if (/^(?:https?|ssh):\/\//.test(remote)) {
    const parsed = new URL(remote);
    return parsed.hostname.toLowerCase() + parsed.pathname.replace(/\.git$|\/$/g, '');
  }
  try { return await realpath(resolve(repo, remote)); } catch { return remote; }
}

const toolVersions = new Map<string, Promise<string>>();

function toolVersion(binary: string, shell: boolean) {
  const key = binary + '|' + String(shell);
  let version = toolVersions.get(key);
  if (!version) {
    version = execute(binary, ['--version'], { windowsHide: true, timeout: 15_000, shell })
      .then(({ stdout }) => stdout.trim()).catch(() => 'unknown');
    toolVersions.set(key, version);
  }
  return version;
}

/** 验证会产生的编译/类型检查产物；只按相对路径快照，不碰 node_modules 与凭据。 */
export async function verificationArtifactPaths(root: string) {
  const paths = ['apps/web/dist', 'apps/server/dist', 'apps/desktop/dist', 'coverage'];
  for (const group of ['apps', 'packages']) {
    const entries = await readdir(join(root, group), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      paths.push(join(group, entry.name, 'dist'));
      const children = await readdir(join(root, group, entry.name), { withFileTypes: true }).catch(() => []);
      for (const child of children) {
        if (child.isFile() && child.name.endsWith('.tsbuildinfo')) paths.push(join(group, entry.name, child.name));
      }
    }
  }
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (entry.isFile() && entry.name.endsWith('.tsbuildinfo')) paths.push(entry.name);
  }
  return paths;
}

function cacheStoreCorruption(error: unknown) {
  const failure = error as { stdout?: string; stderr?: string; message?: string };
  const text = [failure?.stdout, failure?.stderr, failure?.message].filter(Boolean).join('\n');
  return /ERR_PNPM_(?:STORE|INTEGRITY|BAD_JSON|UNEXPECTED_STORE)|EINTEGRITY|integrity checksum failed|store.*(?:corrupt|damaged)|Unexpected end of JSON/i.test(text);
}

// 忽略说明文本。文档脚本、共享包、根配置仍需完整校验。
export function verificationScope(files: string[]): string | undefined {
  if (!files.length) return;
  const code = files.filter(file => !/^(?:(?:CHANGELOG|README)(?:[.-][\w-]+)?|docs\/.+)\.(?:md|txt)$/i.test(file));
  if (!code.length) return 'docs-only';
  if (code.some(file => !/^apps\/(web|desktop|server)\//.test(file))) return;
  const dirs = new Set(code.map(file => file.split('/').slice(0, 2).join('/')));
  return dirs.size < 3 ? [...dirs].sort().join(',') : undefined;
}

const DEPENDENCY_MANIFEST_FIELDS = [
  'name', 'packageManager', 'engines', 'workspaces',
  'type', 'main', 'module', 'types', 'typings', 'exports', 'imports', 'bin', 'files',
  'dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies',
  'peerDependenciesMeta', 'bundledDependencies', 'bundleDependencies',
  'overrides', 'resolutions', 'pnpm',
] as const;

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map(key => [key, sortDeep(record[key])]));
  }
  return value;
}

/** 提取真正影响依赖安装与模块解析的 package.json 字段；忽略 version/scripts/description 等非依赖改动。 */
export function normalizePackageManifest(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { rawHash: createHash('sha256').update(raw).digest('hex') };
    }
    const record = parsed as Record<string, unknown>;
    const picked: Record<string, unknown> = {};
    for (const field of DEPENDENCY_MANIFEST_FIELDS) {
      if (record[field] !== undefined) picked[field] = sortDeep(record[field]);
    }
    return picked;
  } catch {
    return { rawHash: createHash('sha256').update(raw).digest('hex') };
  }
}

/** 计算归一化依赖指纹：锁文件与配置按 Git 对象哈希，各 package.json 只按依赖解析相关字段归一化。 */
export async function computeDependencyFingerprint(path: string): Promise<string> {
  const lockfiles = await git(path, 'ls-files', '-s', '-z', '--', 'pnpm-lock.yaml', 'package-lock.json',
    'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-workspace.yaml', '.npmrc', '*/.npmrc',
    'patches/**', 'pnpmfile.cjs', '.pnpmfile.cjs');
  const manifestList = (await git(path, 'ls-files', '-z', '--', 'package.json', '*/package.json'))
    .split('\0').filter(Boolean).sort();
  const manifests = await Promise.all(manifestList.map(async (file) => {
    const content = await readFile(join(path, file), 'utf8').catch(() => '');
    return [file, normalizePackageManifest(content)] as const;
  }));
  return createHash('sha256').update(JSON.stringify({ version: 2, lockfiles, manifests })).digest('hex');
}

export interface VerifyMergedOptions {
  /** 轮巡结束后手动验证整个 dev，禁止从单项差异缩小范围。 */
  fullProject?: boolean;
  onStage?: (stage: 'install' | 'verify') => void;
  diagnosticFiles?: string[];
  /** 基线诊断优先：不因外部工作区全量验证而退出 busy。 */
  priority?: 'normal' | 'diagnostic';
  /** 合并验证缓存目录；生产由轮巡服务放到数据目录，测试可显式指定。 */
  cacheDir?: string;
  cache?: boolean;
  now?: () => number;
}

export async function verifyMergedProject(path: string, base: string, signal?: AbortSignal,
  options: VerifyMergedOptions = {}): Promise<VerificationCacheReport & { output?: string }> {
  const manifest = await git(path, 'show', base + ':package.json').then(
    text => JSON.parse(text) as { scripts?: Record<string, string>; packageManager?: string }, () => null);
  const candidate = await readFile(join(path, 'package.json'), 'utf8').then(
    text => JSON.parse(text) as typeof manifest, () => null);
  const scriptName = manifest?.scripts?.verify ? 'verify' : 'test';
  if (!manifest?.scripts?.[scriptName] || !candidate?.scripts?.[scriptName] || candidate.scripts[scriptName] !== manifest.scripts[scriptName]) {
    throw new PatrolBlock('缺少可用的基线测试命令，或交付修改了测试入口', '在项目 dev 中确认测试入口后再重试。');
  }
  const pnpm = manifest.packageManager?.startsWith('pnpm@');
  const windows = process.platform === 'win32';
  const binary = pnpm ? 'pnpm' : 'npm';
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMDATA)$/i.test(key)));
  // 合并验收在本机跑完整 verify：实测空载约 19 分钟、3 路并发时 29 分钟，原来的 20 分钟硬顶必然先撞线，
  // 于是「机器慢」会被误判成「交付没通过」。预算按实测留足，并把超时单独报成环境故障。
  const optionsBase = { cwd: path, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
    shell: windows, signal, env: { ...env, CI: 'true' } };
  const install = pnpm ? ['install', '--frozen-lockfile', '--ignore-scripts', '--prefer-offline']
    : ['ci', '--ignore-scripts', '--prefer-offline'];

  const cacheDir = resolve(options.cacheDir ?? defaultVerificationCacheDir());
  const now = options.now ?? Date.now;
  const repository = await repositoryKey(path);
  const merged = await commit(path, 'HEAD');
  const tree = await git(path, 'rev-parse', 'HEAD^{tree}');
  const parents = (await git(path, 'rev-list', '--parents', '-n', '1', 'HEAD')).split(/\s+/).filter(Boolean);
  // 合并提交的第二个父提交才是交付提交；普通提交（基线诊断）指向自身。
  const delivery = parents.length > 2 ? parents[2]! : merged;
  const dependencies = await computeDependencyFingerprint(path);
  const toolchain = [binary + '@' + await toolVersion(binary, windows), 'node@' + process.version,
    'os@' + osRelease()].join(';');
  const platform = process.platform + '-' + process.arch;
  const verifyCommand = binary + ' ' + install.join(' ') + ' && ' + binary + ' run ' + scriptName;
  const dependencyKey = verificationCacheKey({ repository, dependencies, toolchain, platform, store: binary });
  const supportsScope = scriptName === 'verify' && manifest.scripts.verify === 'node scripts/verify.mjs';
  const diagnostic = options.diagnosticFiles?.length ? JSON.stringify(options.diagnosticFiles) : '';
  const diagnosticMode = Boolean(diagnostic || options.priority === 'diagnostic');
  const allowScope = !options.fullProject && supportsScope && !diagnostic && !/^(?:0|off|false|no)$/i.test(process.env['DAEX_VERIFY_SCOPE'] ?? '');
  const files = allowScope
    ? await git(path, 'diff', '--name-only', '--no-renames', base, 'HEAD').catch(() => '') : '';
  const verifyScope = verificationScope(files.split(/\r?\n/).filter(Boolean));
  const fingerprint: VerificationFingerprint = {
    repository, base, delivery, tree, dependencies, packageManager: manifest.packageManager ?? '',
    toolchain, platform, command: verifyCommand, verifier: 'verifyMergedProject@5', selection: diagnostic || verifyScope || 'full',
  };
  const key = verificationCacheKey(fingerprint);
  const dirty = await git(path, 'status', '--porcelain', '--untracked-files=no').catch(() => 'unknown');
  const artifactPaths = await verificationArtifactPaths(path);
  let captured = '';

  const treeSlot = activeTrees.get(path);
  const run = async () => {
    signal?.throwIfAborted();
    const storeDir = join(cacheDir, 'deps', dependencyKey);
    // 默认复用 pnpm/npm 自带的 content-addressable store：它是只读内容寻址的包数据，不含凭据，
    // 也没有工作树语义；逐包哈希天然隔离不同仓库/锁文件，能真正复用已下载依赖。
    // 需要严格“每键独立 store”时设置 DAEX_VERIFY_STORE_ISOLATION=1（首次会重新下载）。
    const isolatedStore = /^(?:1|on|true|yes)$/i.test(process.env['DAEX_VERIFY_STORE_ISOLATION'] ?? '');
    const installArgs = [...install];
    if (isolatedStore) {
      if (pnpm) installArgs.push('--store-dir', storeDir);
      else installArgs.push('--cache', join(storeDir, 'npm-cache'));
    }
    const installOptions = { ...optionsBase, timeout: 10 * 60_000 };
    const verifyMinutes = options.fullProject ? 120 : 45;
    const verifyOptions = { ...optionsBase, timeout: verifyMinutes * 60_000 };
    const started = now();
    let stage: 'install' | 'verify' = 'install';
    let installMs = 0;
    try {
      const canReuse = pnpm && supportsScope && treeSlot?.deps === dependencyKey && treeSlot.ready === dependencyKey &&
        dirty === '' && options.cache !== false && !verificationCacheDisabled() && !toolchain.includes('@unknown') &&
        await lstat(join(path, 'node_modules')).then(s => s.isDirectory(), () => false) &&
        await stat(join(path, 'node_modules', '.modules.yaml')).then(s => s.isFile(), () => false) &&
        await stat(join(path, 'node_modules', '.bin', windows ? 'tsc.cmd' : 'tsc')).then(s => s.isFile(), () => false);
      if (treeSlot) treeSlot.ready = undefined;
      if (!canReuse) {
        options.onStage?.('install');
        try {
          await retryTransport(async () => {
            try { await execute(binary, installArgs, installOptions); }
            catch (error) {
              const result = error as { stdout?: string; stderr?: string };
              const output = [result.stderr, result.stdout].join('\n');
              if (!/\b(?:401|403|ENOSPC|EACCES|EPERM)\b|unauthori[sz]ed|forbidden/i.test(output) &&
                  /ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|ERR_PNPM_FETCH_5\d\d/.test(output)) {
                throw new Error('依赖下载网络中断：' + output.slice(-500));
              }
              throw error;
            }
          }, signal);
        }
        catch (error) {
          // 隔离 store 损坏时只清理本键目录；共享 store 只让包管理器强制重取，绝不删除全局 store。
          if (!cacheStoreCorruption(error)) throw error;
          if (isolatedStore) await rm(storeDir, { recursive: true, force: true }).catch(() => undefined);
          await execute(binary, isolatedStore ? installArgs : [...installArgs, '--force'], installOptions);
        }
        installMs = now() - started;
        await mkdir(join(cacheDir, 'deps'), { recursive: true }).catch(() => undefined);
        await writeFile(join(cacheDir, 'deps', dependencyKey + '.json'), JSON.stringify({
          repository, dependencies, toolchain, platform, isolatedStore,
          at: new Date(now()).toISOString(), installMs,
        }), 'utf8').catch(() => undefined);
        if (treeSlot && pnpm && supportsScope) treeSlot.deps = dependencyKey;
      }
      stage = 'verify';
      options.onStage?.('verify');
      signal?.throwIfAborted();
      const verifyStarted = now();
      // 范围校验：按本次合并相对 base 改动的文件推导受影响目录，只跑这些目录的测试。
      // 无法推导或横跨过多目录时退回全量，避免漏检。
      const verifyEnv = { ...optionsBase.env,
        ...(diagnostic ? { VERIFY_FAILED_FILES: diagnostic } : {}),
        ...(diagnosticMode ? { VERIFY_PRIORITY: 'diagnostic' } : {}),
        ...(supportsScope && !diagnostic && !verificationCacheDisabled() && dirty === '' && options.cache !== false
          ? { VERIFY_MODULE_CACHE: join(cacheDir, 'modules', dependencyKey) } : {}),
        ...(verifyScope === undefined ? {} : { VERIFY_SCOPE: verifyScope }) };
      const verified = await execute(binary, ['run', scriptName], { ...verifyOptions, env: verifyEnv });
      captured = [verified.stdout, verified.stderr].filter(Boolean).join('\n');
      signal?.throwIfAborted();
      if (treeSlot) treeSlot.ready = treeSlot.deps;
      const hits = /^测试计划：命中 (\d+\/\d+)，/m.exec(verified.stdout)?.[1];
      return { installMs, verifyMs: now() - verifyStarted, suiteHits: hits, reusedInstall: canReuse };
    } catch (error) {
      signal?.throwIfAborted();
      const failure = error as { stdout?: string; stderr?: string; killed?: boolean; message?: string; code?: string | number; signal?: string };
      const stageLabel = stage === 'install' ? binary + ' ' + install[0] : binary + ' run ' + scriptName;
      const output = stage === 'install' ? installFailureDetail(failure)
        : [failure.stdout, failure.stderr].filter(Boolean).join('\n').trim();
      const clean = (output || failure.message || '没有输出').replaceAll(path, '.').replaceAll(path.replaceAll('\\', '/'), '.');
      const evidence = clean.length <= 1280 ? clean : clean.slice(0, 400) + '\n…\n' + clean.slice(-870);
      if (stage === 'verify' ? verificationStorageFull(error, [path, cacheDir, tmpdir()]) : isStorageFull(error)) {
        throw new PatrolBlock(stageLabel + ' 磁盘空间不足（已核实）：' + evidence, storageFullSuggestion, { failureCode: 'storage-full' });
      }
      if (/^DAXE_VERIFICATION_RESOURCE_LIMIT=spawn\r?$/m.test(clean)) {
        throw new PatrolBlock('验证资源占用：本机无法启动测试子进程。',
          '等待系统资源恢复后自动重试。', { failureCode: 'verification-resource', retryAfterMs: 120_000 });
      }
      if (/^DAXE_VERIFICATION_RESOURCE_LIMIT=busy\r?$/m.test(clean)) {
        throw new PatrolBlock('验证资源占用：另一条本机验证仍在运行。',
          '等待本机验证结束后自动重试。', { failureCode: 'verification-resource', retryAfterMs: 180_000 });
      }
      if (failure.code === 'ENOMEM' || /^DAXE_VERIFICATION_RESOURCE_LIMIT=memory\r?$/m.test(clean) ||
          (/^FATAL ERROR:.*out of memory/im.test(clean) && /^----- Native stack trace -----/m.test(clean))) {
        throw new PatrolBlock('验证进程内存不足（' + stageLabel + '），已保留交付。',
          '等待系统可用内存恢复后自动重试本次集成。', { failureCode: 'verification-resource', retryAfterMs: 120_000 });
      }
      // 超时 / 缓冲溢出是环境问题：不记成返修失败，也不消耗返修次数，避免把机器负载转嫁成事项卡死。
      if (failure.killed || failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        const reason = failure.killed ? (stage === 'install' ? '安装 10 分钟' : '验证 ' + verifyMinutes + ' 分钟') : '输出超过 32MB';
        throw new PatrolBlock(stageLabel + ' 验证超时或输出超限（' + reason + '）：' + evidence,
          '合并验收按环境故障处理，未记返修次数；等机器空闲（没有并行 verify）后再重试本次集成。');
      }
      if (stage === 'install' && /依赖下载网络中断|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|ERR_PNPM_FETCH_5\d\d/.test(clean)) {
        throw new PatrolBlock(stageLabel + ' 验证环境异常：' + evidence, '检查依赖源、可用磁盘和验证耗时，再重试本次集成。');
      }
      const marker = /^DAXE_FAILED_FILES=(\[.*\])$/m.exec(clean);
      let failedFiles: string[] | undefined;
      if (stage === 'verify' && supportsScope && marker?.[1]) {
        try {
          const list: unknown = JSON.parse(marker[1]);
          if (Array.isArray(list) && list.length && list.length <= 64 &&
              list.every(f => typeof f === 'string' && /^[\w./-]+\.test\.[cm]?[jt]sx?$/.test(f) && !f.includes('..'))) {
            failedFiles = [...new Set<string>(list)].sort();
          }
        } catch { /* 不可靠的列表退回完整基线诊断。 */ }
      }
      // A normal verify failure (typecheck/lint/test) invalidates the result, not a
      // successful frozen installation. No reuse after termination, install failure or unknown exit.
      if (treeSlot && stage === 'verify' && failure.code === 1 && !failure.signal && !failure.killed) {
        treeSlot.ready = treeSlot.deps;
      }
      throw new PatrolMergeTestFailure(base, (stage === 'install' ? '依赖安装失败' : '合并结果测试未通过') + '（' + stageLabel + '）：' + evidence,
        { command: stageLabel, stage, failedFiles,
          diagnosticOutput: stage === 'verify' ? clean.slice(-256 * 1024) : undefined });
    }
  };

  const result = await runCachedVerification({
    cacheDir, key, fingerprint, repository, base, delivery, merged, tree, root: path,
    command: verifyCommand, toolchain, artifactPaths,
    enabled: !diagnostic && options.cache !== false && dirty === '', run,
    ttlMs: Number(process.env['DAEX_VERIFY_CACHE_TTL_MS']) || undefined,
    lockWaitMs: Number(process.env['DAEX_VERIFY_CACHE_LOCK_WAIT_MS']) || undefined,
    lockStaleMs: Number(process.env['DAEX_VERIFY_CACHE_LOCK_STALE_MS']) || (options.fullProject ? 140 * 60_000 : undefined),
  });
  return { ...result, ...(captured ? { output: captured } : {}) };
}

// One lightweight conflict check may run alongside a build. An old Git, a
// missing object or an ambiguous result always falls back to the real merge.
export async function conflictPreflight(repo: string, base: string, head: string, signal?: AbortSignal) {
  if (!sha.test(base) || !sha.test(head)) return;
  try {
    await execute(await ensurePatrolGit(), ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', base, head],
      { cwd: repo, signal, timeout: 20_000, windowsHide: true, maxBuffer: 512 * 1024 });
  } catch (error) {
    signal?.throwIfAborted();
    const failure = error as { code?: number; stdout?: string };
    if (failure.code !== 1 || !failure.stdout?.endsWith('\0')) return;
    const [tree, ...paths] = failure.stdout.split('\0');
    if (tree && sha.test(tree) && paths[0]) return paths.filter(Boolean);
  }
}

export interface MergeDevOptions<D = unknown> {
  /** 包装「合并验证 + 失败后的即时基线诊断」，让两者连续持有同一 :build 租约不被下一项抢占。 */
  withBuildSlot?: <T>(signal: AbortSignal | undefined, run: (buildSignal?: AbortSignal) => Promise<T>) => Promise<T>;
  /** 合并验证抛出 PatrolMergeTestFailure 后，在释放 mergeSlot 与 :build 前立即执行基线诊断。 */
  onTestFailure?: (error: PatrolMergeTestFailure, signal?: AbortSignal) => Promise<D>;
}

export type MergeDevResult<D = never> =
  | { merged: string; stale?: undefined; failed?: undefined; diagnosis?: undefined }
  | { stale: string; merged?: undefined; failed?: undefined; diagnosis?: undefined }
  | { failed: PatrolMergeTestFailure; diagnosis: D; merged?: undefined; stale?: undefined };

export async function mergeDev<D = never>(repo: string, root: string, base: string, head: string,
  signal?: AbortSignal, verify?: VerifyMerged,
  allowFreshBase = false, priority?: MergePriority, options?: MergeDevOptions<D>): Promise<MergeDevResult<D>> {
  const key = await repositoryKey(repo);
  if (mergeInProgress(key)) {
    await withMergeSlot('preflight\0' + key, priority, signal, async () => {
      if (!mergeInProgress(key)) return;
      const snapshot = await commit(repo, 'refs/remotes/origin/dev').catch(() => undefined);
      if (!snapshot) return;
      const conflicts = await conflictPreflight(repo, snapshot, head, signal);
      if (conflicts && await fetchDev(repo) === snapshot) throw new PatrolMergeConflict(snapshot, conflicts);
    });
  }
  const run = () => integrateDev(repo, root, base, head, verify, signal, allowFreshBase, options);
  return withMergeSlot(key, priority, signal, run);
}

async function integrateDev<D = never>(repo: string, root: string, base: string, head: string,
  verify: VerifyMerged | undefined, signal: AbortSignal | undefined, allowFreshBase: boolean,
  options?: MergeDevOptions<D>): Promise<MergeDevResult<D>> {
  signal?.throwIfAborted();
  const current = await fetchDev(repo);
  if (await contains(repo, head, current)) {
    // 重启补验已在远端的交付。只检查交付本身，避免把后续无关提交算到本事项。
    if (!verify) await git(repo, 'show', '--format=', '--check', '--diff-merges=first-parent', head, '--');
    return { merged: current };
  }
  const slot = await borrowTree(repo, root, current, 'integrate');
  const path = slot.tree.path;
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    await git(path, 'merge', '--abort').catch(() => undefined);
    await releaseTree(slot);
  };
  try {
    try {
      await git(path, '-c', 'user.name=Daxe Automation', '-c', 'user.email=automation@daxe.local',
        'merge', '--no-ff', '--no-edit', head);
    } catch (error) {
      const files = await git(path, 'diff', '--name-only', '--diff-filter=U', '-z');
      if (files) throw new PatrolMergeConflict(current, files.split('\0').filter(Boolean));
      throw error;
    }
    // 有人工或模型审核时必须重新审核变化后的基线，免审项目仍必须验证最新集成结果。
    if (current !== base && !allowFreshBase) return { stale: current };
    const merged = await commit(path, 'HEAD');
    try { await git(path, 'diff', '--check', current, merged); }
    catch (error) { throw new PatrolMergeTestFailure(current, error instanceof Error ? error.message : String(error)); }
    // 默认到此已完成 Git 合并与差异检查。只有显式传入验证器才需要构建名额和基线复测。
    const runVerify = async (buildSignal?: AbortSignal): Promise<MergeDevResult<D> | undefined> => {
      if (!verify) return;
      try {
        await verify(path, current, buildSignal);
        return undefined;
      } catch (error) {
        if (error instanceof PatrolMergeTestFailure && options?.onTestFailure) {
          // 先归还洁净工作树，让随后的基线诊断直接复用同一份 node_modules，
          // 同时继续持有 mergeSlot 与 :build，避免下一项抢占验证资源。
          await release();
          const diagnosis = await options.onTestFailure(error, buildSignal);
          return { failed: error, diagnosis };
        }
        throw error;
      }
    };
    const failed = verify && options?.withBuildSlot ? await options.withBuildSlot(signal, runVerify) : await runVerify(signal);
    if (failed) return failed;
    signal?.throwIfAborted();
    const latest = await fetchDevOnce(repo);
    if (latest !== current) return { stale: latest };
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      try { await git(path, 'push', 'origin', merged + ':refs/heads/dev'); break; }
      catch (error) {
        // Push may have succeeded even when the network dropped before its receipt.
        const updated = await fetchDevOnce(repo);
        if (await contains(repo, merged, updated)) return { merged: updated };
        if (updated !== current) return { stale: updated };
        if (attempt || classifyFailure(error).code !== 'network-transient') throw error;
        await wait(1500, undefined, { signal });
      }
    }
    if (!await contains(repo, head, await fetchDevOnce(repo))) throw new Error('远端尚未确认包含审核提交');
    return { merged };
  } finally {
    await release();
  }
}

export async function reviewWorktree(root: string, repo: string, issueId: string, head: string) {
  return preparePatrolWorktree(root, repo, `review|${issueId}|${head}`, head);
}

export const patrolWorktreeRoot = (dbPath: string) => join(dirname(dbPath), 'patrol-worktrees');

/* -------------------------------------------------------------------------- */
/* TAN-11195：事项级代码交付查询、按文件 Diff 与安全回滚                        */
/* -------------------------------------------------------------------------- */

export type DiffFileStatus = 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'U' | 'X' | 'B';

export type DiffFileStat = {
  path: string;
  oldPath?: string;
  status: DiffFileStatus;
  additions: number;
  deletions: number;
  binary: boolean;
};

export type DiffStatResult = {
  base: string;
  head: string;
  files: DiffFileStat[];
  totalFiles: number;
  additions: number;
  deletions: number;
};

export type RollbackResult = {
  branch: string;
  previous: string;
  reverted: string;
  rollbackSha: string;
  verifiedAt: string;
};

export type ResetWorktreeResult = {
  directory: string;
  base: string;
  removedUntracked: number;
  head: string;
  clean: boolean;
};

/** 只允许相对于仓库根的普通路径，拒绝绝对路径、盘符与 .. 穿越。 */
export function safeRepositoryPath(value: string): string {
  const path = value.trim().replaceAll('\\', '/');
  if (!path || path.length > 1024 || path.startsWith('/') || /^[A-Za-z]:/.test(path) ||
      path.split('/').some((part) => part === '..' || part === '' || part === '.' || part.includes('\0'))) {
    throw new PatrolBlock('文件路径不合法', '使用相对于仓库根的文件路径，不要包含 ..、盘符或空段。');
  }
  return path;
}

/** Git Diff 可能很大：单独的缓冲区，避免污染常规 git 调用的小缓冲上限。 */
async function gitLarge(cwd: string, ...args: string[]) {
  const binary = await ensurePatrolGit();
  try {
    const gitArgs = process.platform === 'win32' ? ['-c', 'core.longpaths=true', ...args] : args;
    const { stdout } = await execute(binary, gitArgs, {
      cwd, timeout: 60_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' },
    });
    return stdout;
  } catch (error) {
    const e = error as { stderr?: unknown; message?: unknown; killed?: unknown };
    const detail = String(e?.stderr ?? '').trim() || String(e?.message ?? '').trim();
    throw new PatrolBlock(`Git 查询失败（${args[0]}）${detail ? `：${detail.split(/\r?\n/)[0]?.slice(0, 200)}` : ''}`,
      '核对提交 SHA 是否存在、仓库是否可读后重试。');
  }
}

function quoteRef(ref: string) {
  if (!sha.test(ref) && !/^refs\/[A-Za-z0-9._/-]+$/.test(ref) && !/^(?:origin\/)?[A-Za-z0-9._/-]+$/.test(ref)) {
    throw new PatrolBlock('Git 引用不合法', '使用完整提交 SHA 或合法的分支引用。');
  }
  return ref;
}

function validBranch(value: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/.test(value) || value.includes('..') ||
      value.endsWith('/') || value.endsWith('.lock') || value.includes('@{')) {
    throw new PatrolBlock('目标分支不合法', '使用 dev、main 这类不含空格与控制字符的分支名。');
  }
  return value;
}

/** `git diff --name-status -z` 解析（含 rename/copy 的双路径）。 */
function parseNameStatus(raw: string) {
  const tokens = raw.split('\0');
  const rows: Array<{ status: DiffFileStatus; path: string; oldPath?: string }> = [];
  for (let index = 0; index < tokens.length; index++) {
    const code = tokens[index];
    if (!code) continue;
    const status = code[0] as DiffFileStatus;
    if (status === 'R' || status === 'C') {
      const oldPath = tokens[++index];
      const path = tokens[++index];
      if (oldPath && path) rows.push({ status, oldPath, path });
    } else {
      const path = tokens[++index];
      if (path) rows.push({ status, path });
    }
  }
  return rows;
}

/** `git diff --numstat -z` 解析；rename 记录第三列为空，后跟旧/新两个路径。 */
function parseNumstat(raw: string) {
  const tokens = raw.split('\0');
  const rows: Array<{ path: string; oldPath?: string; additions: number; deletions: number; binary: boolean }> = [];
  for (let index = 0; index < tokens.length; index++) {
    const header = tokens[index];
    if (!header) continue;
    const fields = header.split('\t');
    const add = fields[0] ?? '';
    const del = fields[1] ?? '';
    let path = fields.slice(2).join('\t');
    let oldPath: string | undefined;
    if (!path) {
      oldPath = tokens[++index];
      path = tokens[++index] ?? '';
    }
    if (!path) continue;
    rows.push({
      path,
      ...(oldPath ? { oldPath } : {}),
      additions: /^\d+$/.test(add) ? Number(add) : 0,
      deletions: /^\d+$/.test(del) ? Number(del) : 0,
      binary: add === '-' || del === '-',
    });
  }
  return rows;
}

/**
 * 准确的文件变更统计：状态 + 增删行数（二进制文件不计行，标记 binary）。
 * 只读，不修改工作树；调用方负责传入已校验的 base/head SHA。
 */
export async function diffStat(cwd: string, base: string, head: string): Promise<DiffStatResult> {
  const [statusRaw, numstatRaw] = await Promise.all([
    gitLarge(cwd, 'diff', '--name-status', '-z', '--find-renames', '--find-copies', quoteRef(base), quoteRef(head)),
    gitLarge(cwd, 'diff', '--numstat', '-z', '--find-renames', '--find-copies', quoteRef(base), quoteRef(head)),
  ]);
  const statuses = parseNameStatus(statusRaw);
  const numbers = parseNumstat(numstatRaw);
  const byPath = new Map(numbers.map((row) => [row.path, row]));
  const byOldPath = new Map(numbers.filter((row) => row.oldPath).map((row) => [row.oldPath!, row]));
  const files = statuses.map<DiffFileStat>((entry) => {
    const stat = byPath.get(entry.path) ?? (entry.oldPath ? byOldPath.get(entry.oldPath) : undefined);
    return {
      path: entry.path,
      ...(entry.oldPath ? { oldPath: entry.oldPath } : {}),
      status: entry.status,
      additions: stat?.additions ?? 0,
      deletions: stat?.deletions ?? 0,
      binary: stat?.binary ?? false,
    };
  });
  return {
    base,
    head,
    files,
    totalFiles: files.length,
    additions: files.reduce((sum, file) => sum + file.additions, 0),
    deletions: files.reduce((sum, file) => sum + file.deletions, 0),
  };
}

export type DiffTextResult = {
  base: string;
  head: string;
  file?: string;
  diff: string;
  bytes: number;
  truncated: boolean;
};

/** 完整或单文件 Diff；超过 maxBytes 时按字节安全截断并显式标记 truncated。 */
export async function diffText(cwd: string, base: string, head: string,
  options: { file?: string; maxBytes?: number; contextLines?: number } = {}): Promise<DiffTextResult> {
  const maxBytes = Math.min(Math.max(options.maxBytes ?? 512 * 1024, 4 * 1024), 8 * 1024 * 1024);
  const context = Math.min(Math.max(options.contextLines ?? 3, 0), 50);
  const args = ['diff', '--no-color', '--no-ext-diff', '--find-renames', '--find-copies',
    `--unified=${context}`, quoteRef(base), quoteRef(head)];
  const file = options.file ? safeRepositoryPath(options.file) : undefined;
  if (file) args.push('--', file);
  // 先落到临时文件再按字节读取：超大 Diff 不会撑爆内存，也能稳定执行截断。
  const folder = await mkdtemp(join(tmpdir(), 'daex-diff-'));
  const output = join(folder, 'diff.patch');
  try {
    const binary = await ensurePatrolGit();
    const diffArgs = [args[0]!, `--output=${output}`, ...args.slice(1)];
    const gitArgs = process.platform === 'win32'
      ? ['-c', 'core.longpaths=true', ...diffArgs]
      : diffArgs;
    await execute(binary, gitArgs, {
      cwd, timeout: 120_000, windowsHide: true, maxBuffer: 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' },
    });
    const info = await stat(output);
    const truncated = info.size > maxBytes;
    const length = Math.min(info.size, truncated ? maxBytes + 1 : info.size);
    const handle = await open(output, 'r');
    let raw: string;
    try {
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, 0);
      raw = buffer.toString('utf8');
    } finally {
      await handle.close();
    }
    if (!truncated) {
      return { base, head, ...(file ? { file } : {}), diff: raw, bytes: info.size, truncated: false };
    }
    // 按字节切后再回退到最后一个换行，避免把 UTF-8 多字节字符或 hunk 行截成半截。
    const lastNewline = raw.lastIndexOf('\n');
    const cut = lastNewline > 0 ? raw.slice(0, lastNewline + 1) : raw;
    const suffix = `\n... [diff 已截断：原始 ${info.size} 字节，当前上限 ${maxBytes} 字节；请用 file 参数按文件加载] ...\n`;
    return { base, head, ...(file ? { file } : {}), diff: cut + suffix, bytes: info.size, truncated: true };
  } catch (error) {
    if (error instanceof PatrolBlock) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new PatrolBlock(`Git Diff 查询失败：${detail.slice(0, 200)}`, '核对提交 SHA 或减少单文件范围后重试。');
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** 读取某个提交中的文件内容（用于行级评论的代码上下文）。 */
export async function fileAtRevision(cwd: string, ref: string, file: string): Promise<string> {
  const path = safeRepositoryPath(file);
  return await gitLarge(cwd, 'show', `${quoteRef(ref)}:${path}`);
}

/**
 * 未合并回滚：只允许重置「链接工作树」，绝不 reset 用户的主工作区。
 * 先 reset --hard 到基线，再 clean -fd 清理未跟踪文件（保留 .gitignore 的依赖目录）。
 */
export async function resetIsolatedWorktree(directory: string, base: string): Promise<ResetWorktreeResult> {
  if (!sha.test(base)) throw new PatrolBlock('基线 SHA 不合法', '核对事项记录的基线提交。');
  const exists = await stat(directory).then((info) => info.isDirectory()).catch(() => false);
  if (!exists) throw new PatrolBlock('隔离工作树不存在', '工作树可能已被清理，无法执行未合并回滚。');
  const inside = await git(directory, 'rev-parse', '--is-inside-work-tree').catch(() => '');
  if (inside !== 'true') throw new PatrolBlock('目录不是 Git 工作树', '核对事项的隔离工作目录。');
  const [gitDir, commonDir] = await Promise.all([
    git(directory, 'rev-parse', '--absolute-git-dir'),
    git(directory, 'rev-parse', '--git-common-dir'),
  ]);
  const common = resolve(directory, commonDir);
  const primary = resolve(common, '..');
  // 主工作区的 .git 与 commonDir 指向同一个目录；链接工作树的 git-dir 位于 commonDir/worktrees/<name>。
  if (resolve(gitDir) === common || resolve(directory) === primary) {
    throw new PatrolBlock('拒绝重置主工作区', '回滚只允许在事项的隔离工作树执行，请改在独立 worktree 中操作。');
  }
  const untracked = await git(directory, 'ls-files', '--others', '--exclude-standard');
  await git(directory, 'reset', '--hard', base);
  await git(directory, 'clean', '-fd');
  const head = await commit(directory, 'HEAD');
  const dirty = await git(directory, 'status', '--porcelain');
  return {
    directory,
    base,
    removedUntracked: untracked ? untracked.split(/\r?\n/).filter(Boolean).length : 0,
    head,
    clean: dirty === '',
  };
}

export class PatrolRevertConflict extends Error {
  readonly commit: string;
  constructor(commit: string, detail: string) {
    super(detail);
    this.commit = commit;
  }
}

export type RevertMergedInput = {
  repo: string;
  root: string;
  /** 目标分支，默认 dev；绝不 force push。 */
  branch?: string;
  /** 要回滚的提交；缺省使用事项记录的 mergedSha。 */
  revertSha: string;
  /** 推送前运行的验证；抛错即中止，不推送。 */
  verify?: (path: string) => Promise<unknown>;
};

/**
 * 已合并回滚：在独立临时 worktree 里 revert 目标提交，验证通过后普通 push 回目标分支。
 * 任何一步失败都清理临时工作树；push 不使用 --force，远端前进时直接失败而不是覆盖。
 */
export async function revertMergedDelivery(input: RevertMergedInput): Promise<RollbackResult> {
  const branch = validBranch(input.branch ?? 'dev');
  if (!sha.test(input.revertSha)) throw new PatrolBlock('回滚提交 SHA 不合法', '使用完整 40 位提交 SHA。');
  await mkdir(input.root, { recursive: true });
  const remoteRef = `refs/remotes/origin/${branch}`;
  await retryTransport(() => git(input.repo, 'fetch', '--no-tags', 'origin',
    `+refs/heads/${branch}:${remoteRef}`));
  const previous = await commit(input.repo, remoteRef);
  if (!await contains(input.repo, input.revertSha, previous)) {
    throw new PatrolBlock('目标提交不在目标分支上', '确认合并记录或刷新目标分支后再回滚。');
  }
  // 同一个提交被回滚两次会把回滚再次取反（等于恢复原改动），必须先拦住。
  const existing = await git(input.repo, 'log', '--format=%H', `--grep=This reverts commit ${input.revertSha}`,
    previous).catch(() => '');
  if (existing) {
    throw new PatrolBlock('目标提交已有回滚提交', `已存在 ${existing.split(/\r?\n/)[0]?.slice(0, 12)}；不要重复回滚。`);
  }
  const parents = (await git(input.repo, 'rev-list', '--parents', '-n', '1', input.revertSha))
    .split(/\s+/).filter(Boolean);
  const mergeParentArgs = parents.length > 2 ? ['-m', '1'] : [];
  const folder = await mkdtemp(join(input.root, 'rollback-'));
  const path = join(folder, 'git');
  let created = false;
  try {
    await git(input.repo, 'worktree', 'add', '--detach', path, previous);
    created = true;
    try {
      await git(path, '-c', 'user.name=Daxe Automation', '-c', 'user.email=automation@daxe.local',
        'revert', '--no-edit', ...mergeParentArgs, input.revertSha);
    } catch (error) {
      const conflicts = await git(path, 'diff', '--name-only', '--diff-filter=U').catch(() => '');
      await git(path, 'revert', '--abort').catch(() => undefined);
      if (conflicts) {
        throw new PatrolRevertConflict(input.revertSha,
          '回滚冲突：' + conflicts.split(/\r?\n/).filter(Boolean).join('、'));
      }
      throw error;
    }
    const rollbackSha = await commit(path, 'HEAD');
    if (rollbackSha === previous) throw new PatrolBlock('回滚没有产生新提交', '核对目标提交是否已被回滚。');
    if (input.verify) await input.verify(path);
    await git(path, 'push', 'origin', `${rollbackSha}:refs/heads/${branch}`);
    await retryTransport(() => git(input.repo, 'fetch', '--no-tags', 'origin',
      `+refs/heads/${branch}:${remoteRef}`));
    const published = await commit(input.repo, remoteRef);
    if (!await contains(input.repo, rollbackSha, published)) {
      throw new PatrolBlock('远端未确认回滚提交', '刷新目标分支后核对是否已被其它提交覆盖。');
    }
    return { branch, previous, reverted: input.revertSha, rollbackSha, verifiedAt: new Date().toISOString() };
  } finally {
    if (created) {
      await git(path, 'revert', '--abort').catch(() => undefined);
      await git(input.repo, 'worktree', 'remove', '--force', path).catch(() => undefined);
    }
    await rm(folder, { recursive: true, force: true }).catch(() => undefined);
  }
}
