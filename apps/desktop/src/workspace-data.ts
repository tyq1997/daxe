import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;

export async function workspaceDatabase(options: {
  userData: string;
  useProfileDirectory: boolean;
  chooseWorkspace: () => Promise<string | undefined>;
}): Promise<string | undefined> {
  const profileDatabase = join(options.userData, 'data', 'daex.db');
  if (options.useProfileDirectory) return profileDatabase;
  const binding = join(options.userData, 'workspace-directory');
  const saved = await readFile(binding, 'utf8').catch((error: unknown) => {
    if (errorCode(error) !== 'ENOENT') throw error;
    return undefined;
  });
  if (saved !== undefined) {
    if (!isAbsolute(saved)) throw new Error('已保存的 Daxe 工作目录无效。');
    const database = join(saved, '.daxe', 'daex.db');
    const data = await stat(dirname(database)).catch((error: unknown) => {
      if (errorCode(error) !== 'ENOENT') throw error;
      return undefined;
    });
    if (!data?.isDirectory()) throw new Error(`找不到已绑定的 Daxe 数据目录：${dirname(database)}。请恢复原目录或重新连接磁盘后重试。`);
    return database;
  }

  // Existing desktop profiles continue to open their original database.
  if (existsSync(profileDatabase)) return profileDatabase;
  const selected = await options.chooseWorkspace();
  if (!selected) return undefined;
  const workspace = await realpath(selected);
  if (!(await stat(workspace)).isDirectory()) throw new Error(`Daxe 工作目录不是文件夹：${workspace}`);
  const data = join(workspace, '.daxe');
  await mkdir(data, { recursive: true });
  // Keep local databases and worktrees out of Git when the workspace is a repository.
  await writeFile(join(data, '.gitignore'), '*\n', { flag: 'wx' }).catch((error: unknown) => {
    if (errorCode(error) !== 'EEXIST') throw error;
  });
  await mkdir(options.userData, { recursive: true });
  await writeFile(binding, workspace, { flag: 'wx' });
  return join(data, 'daex.db');
}
