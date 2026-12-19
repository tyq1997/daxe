import { randomUUID } from 'node:crypto';
import { lstat, mkdtemp, readdir, realpath, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';

type Git = (cwd: string, ...args: string[]) => Promise<string>;
type Report = (detail: string) => void;
export class ProtectedCheckout extends Error {}

async function inspect(path: string) {
  return lstat(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
    return undefined;
  });
}

// An interrupted clone has no checkout, index, local refs or linked worktrees.
// Never infer that a directory can be replaced just because Git failed to read it.
async function emptyClone(path: string) {
  const entries = await readdir(path);
  if (!entries.length) return true;
  if (entries.length !== 1 || entries[0] !== '.git') return false;
  const metadata = join(path, '.git');
  const names = await readdir(metadata);
  // A failed legacy fetch after the clone timed out leaves an empty FETCH_HEAD.
  const fetched = await inspect(join(metadata, 'FETCH_HEAD'));
  if (fetched && (!fetched.isFile() || fetched.size)) return false;
  if (names.some(n => !['HEAD', 'FETCH_HEAD', 'config', 'description', 'hooks', 'info', 'objects', 'refs'].includes(n))) return false;
  if (names.includes('refs')) {
    const entries = await readdir(join(metadata, 'refs'), { recursive: true, withFileTypes: true });
    if (entries.some(e => !e.isDirectory())) return false;
  }
  return true;
}

async function validate(git: Git, path: string, remote: string, fresh: boolean, report: Report): Promise<void> {
  const top = await git(path, 'rev-parse', '--show-toplevel');
  if (await realpath(top) !== await realpath(path)) throw new ProtectedCheckout('工作目录不属于预期仓库');
  const remotes = await git(path, 'remote');
  const missing = !remotes;
  const matches = (url: string) => url === remote ||
    (isAbsolute(remote) && isAbsolute(url) && !url.includes('\n') && resolve(remote) === resolve(url));
  if (remotes && !remotes.split('\n').includes('origin')) throw new ProtectedCheckout('只存在其他远端');
  if (!missing) {
    const read = await git(path, 'remote', 'get-url', '--all', 'origin');
    const push = await git(path, 'remote', 'get-url', '--push', '--all', 'origin');
    if (!matches(read) || !matches(push)) throw new ProtectedCheckout('origin 读写地址与项目绑定不一致');
  }
  const local = await git(path, 'rev-parse', '--verify', 'refs/heads/dev^{commit}');
  const head = await git(path, 'rev-parse', '--verify', 'HEAD^{commit}');
  if (missing) {
    if (fresh || head !== local || await git(path, 'status', '--porcelain')) {
      throw new ProtectedCheckout('缺失 origin 且工作目录状态不安全');
    }
    await git(path, 'remote', 'add', 'origin', remote);
    report('已按项目绑定补回托管仓库 origin，保留原工作树。');
    return validate(git, path, remote, false, report);
  }
  if (!fresh && !await git(path, 'for-each-ref', '--format=%(objectname)', 'refs/remotes/origin/dev')) {
    await git(path, 'fetch', '--no-tags', 'origin', 'refs/heads/dev:refs/remotes/origin/dev');
    report('已重新拉取缺失的 origin/dev 引用。');
  }
  const base = await git(path, 'rev-parse', '--verify', 'refs/remotes/origin/dev^{commit}');
  if (fresh) {
    if (local !== head || head !== base) throw new Error('克隆后 HEAD、dev 与 origin/dev 不一致');
    await git(path, 'fsck', '--connectivity-only', '--no-dangling');
  }
}

async function prepare(git: Git, path: string, remote: string, report: Report) {
  const original = await inspect(path);
  if (original) {
    const metadata = await inspect(join(path, '.git'));
    if (!original.isDirectory() || (metadata && !metadata.isDirectory())) {
      throw new ProtectedCheckout('托管路径存在链接、文件或外部工作树');
    }
    if (!await emptyClone(path)) {
      if (!metadata) throw new ProtectedCheckout('目录存在非仓库文件');
      await validate(git, path, remote, false, report);
      return path;
    }
    if (metadata && await inspect(join(path, '.git', 'config'))) {
      const config = await git(path, 'config', '--file', join(path, '.git', 'config'), '--list');
      for (const line of config.split('\n')) {
        if (/^remote\./i.test(line) && !line.startsWith('remote.origin.fetch=') &&
            line !== 'remote.origin.url=' + remote) throw new ProtectedCheckout('未完成仓库的远端配置与项目不一致');
      }
    }
    report('发现未完成的克隆，将在独立目录重建并验证，原目录保留。');
  }
  const staging = await mkdtemp(path + '.clone-');
  const backup = path + '.interrupted-' + randomUUID();
  let activated = false;
  try {
    await git(dirname(path), 'clone', '--progress', '--no-tags', '--single-branch', '--branch', 'dev', '--', remote, staging);
    await validate(git, staging, remote, true, report);
    const current = await inspect(path);
    if (original) {
      if (!current?.isDirectory() || current.ino !== original.ino || current.mtimeMs !== original.mtimeMs ||
          !await emptyClone(path)) throw new ProtectedCheckout('重建期间原目录发生变化');
      await rename(path, backup);
    } else if (current) throw new ProtectedCheckout('克隆期间目标目录已被占用');
    try {
      await rename(staging, path);
      activated = true;
    } catch (error) {
      if (original && !await inspect(path)) await rename(backup, path);
      throw error;
    }
    if (original) report('仓库重建验证通过，原目录保存在 ' + backup);
    return path;
  } finally {
    if (!activated) await rm(staging, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined);
  }
}

const preparing = new Map<string, Promise<string>>();
export function managedCheckout(git: Git, checkout: string, remote: string, report: Report) {
  const path = resolve(checkout);
  const pending = preparing.get(path);
  if (pending) return pending;
  const request = prepare(git, path, remote, report).finally(() => preparing.delete(path));
  preparing.set(path, request);
  return request;
}
