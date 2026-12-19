import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { workspaceDatabase } from './workspace-data.ts';

test('fresh desktop binds its database to the selected work directory across restarts', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'daxe-workspace-data-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const userData = join(root, 'profile');
  const workspace = join(root, '工作区');
  await mkdir(workspace);
  const selected = await realpath(workspace);
  const options = { userData, useProfileDirectory: false, chooseWorkspace: async () => workspace };
  const dbPath = join(selected, '.daxe', 'daex.db');
  assert.equal(await workspaceDatabase(options), dbPath);
  assert.equal(await readFile(join(selected, '.daxe', '.gitignore'), 'utf8'), '*\n');
  const restart = { ...options, chooseWorkspace: async () => { throw new Error('already bound'); } };
  assert.equal(await workspaceDatabase(restart), dbPath);
  await rename(workspace, join(root, 'disconnected'));
  await assert.rejects(workspaceDatabase(restart), /找不到已绑定的 Daxe 数据目录/);
});

test('existing desktop keeps its profile database and cancellation creates no binding', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'daxe-legacy-data-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const userData = join(root, 'profile');
  const profile = join(userData, 'data', 'daex.db');
  const options = { userData, useProfileDirectory: false, chooseWorkspace: async () => undefined };
  assert.equal(await workspaceDatabase(options), undefined);
  await assert.rejects(readFile(join(userData, 'workspace-directory')), { code: 'ENOENT' });
  await mkdir(join(userData, 'data'), { recursive: true });
  await writeFile(profile, 'existing');
  assert.equal(await workspaceDatabase({
    ...options, chooseWorkspace: async () => { throw new Error('legacy profile'); },
  }), profile);
  assert.equal(await readFile(profile, 'utf8'), 'existing');
});
