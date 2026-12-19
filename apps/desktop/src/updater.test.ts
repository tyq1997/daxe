import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import {
  DesktopUpdater,
  reconcileUpdaterBlockmapCache,
  resolveUpdateFeedUrl,
  resolveUpdaterCacheDir,
  type AutoUpdaterLike,
  type UpdaterLogger,
} from './updater.ts';
import { selectWslDistro } from './local-honcho.ts';

class FakeAutoUpdater extends EventEmitter implements AutoUpdaterLike {
  autoDownload = true;
  disableDifferentialDownload = true;
  autoInstallOnAppQuit = false;
  logger?: UpdaterLogger | null;
  feedOptions: { provider: 'generic'; url: string } | null = null;
  installed = false;
  onDownload?: () => void;
  availableFiles?: Array<{ size?: number }>;

  setFeedURL(options: { provider: 'generic'; url: string }): void {
    this.feedOptions = options;
  }

  async checkForUpdates(): Promise<void> {
    this.emit('checking-for-update');
    this.emit('update-available', {
      version: '0.2.5',
      releaseNotes: '增量更新测试版本',
      ...(this.availableFiles ? { files: this.availableFiles } : {}),
    });
  }

  async downloadUpdate(): Promise<void> {
    this.onDownload?.();
    this.emit('download-progress', { percent: 48.5, transferred: 4_850_000, total: 10_000_000, bytesPerSecond: 1_000_000 });
    this.emit('update-downloaded', { version: '0.2.5' });
  }

  quitAndInstall(): void {
    this.installed = true;
  }
}

test('resolveUpdateFeedUrl 仅允许 HTTPS 或本机回环 HTTP', () => {
  assert.equal(resolveUpdateFeedUrl(), 'https://www.daxe.online/releases/');
  assert.equal(resolveUpdateFeedUrl('http://127.0.0.1:4123/releases'), 'http://127.0.0.1:4123/releases/');
  assert.throws(() => resolveUpdateFeedUrl('http://example.com/releases/'));
  assert.throws(() => resolveUpdateFeedUrl('not-a-url'));
});

test('开发预览态返回 unsupported，不触发更新检查', async () => {
  const updater = new DesktopUpdater({ currentVersion: '0.2.4', isPackaged: false });
  const state = await updater.checkForUpdates();
  assert.equal(state.status, 'unsupported');
  assert.equal(state.currentVersion, '0.2.4');
  assert.throws(() => updater.installUpdate());
});

test('打包态完整状态流转：检查 -> 发现新版本 -> 增量下载 -> 退出安装', async () => {
  const fake = new FakeAutoUpdater();
  const transitions: string[] = [];
  const updater = new DesktopUpdater({
    currentVersion: '0.2.4',
    isPackaged: true,
    updater: fake,
    onStateChange: (s) => transitions.push(s.status),
  });

  const checked = await updater.checkForUpdates();
  assert.equal(fake.autoDownload, false);
  assert.equal(fake.disableDifferentialDownload, false);
  assert.equal(fake.autoInstallOnAppQuit, true);
  assert.equal(fake.feedOptions?.url, 'https://www.daxe.online/releases/');
  assert.equal(checked.status, 'available');
  assert.equal(checked.availableVersion, '0.2.5');
  assert.equal(checked.releaseNotes, '增量更新测试版本');

  const downloaded = await updater.downloadUpdate();
  assert.equal(downloaded.status, 'downloaded');
  assert.equal(downloaded.progress?.percent, 100);
  assert.ok(transitions.includes('downloading'));

  updater.installUpdate();
  assert.equal(fake.installed, true);
});

test('selectWslDistro 跳过 docker-desktop 并优先匹配 Ubuntu 发行版', () => {
  assert.equal(selectWslDistro(['docker-desktop', 'ubuntu-tun']), 'ubuntu-tun');
  assert.equal(selectWslDistro(['docker-desktop', 'ubuntu-tun', 'Ubuntu-24.04']), 'Ubuntu-24.04');
  assert.equal(selectWslDistro(['docker-desktop', 'ubuntu-tun', 'Ubuntu-24.04'], 'ubuntu-tun'), 'ubuntu-tun');
  assert.equal(selectWslDistro(['docker-desktop', 'docker-desktop-data']), undefined);
});

test('resolveUpdaterCacheDir 读取 app-update.yml 并仅在 Windows 返回缓存路径', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-updater-res-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'app-update.yml'), "provider: generic\nupdaterCacheDirName: '@custom-updater'\n");

  assert.equal(
    resolveUpdaterCacheDir({ resourcesPath: dir, env: { LOCALAPPDATA: 'C:\\Users\\Test\\AppData\\Local' }, platform: 'win32' }),
    join('C:\\Users\\Test\\AppData\\Local', '@custom-updater'),
  );
  assert.equal(
    resolveUpdaterCacheDir({ env: { LOCALAPPDATA: 'C:\\Users\\Test\\AppData\\Local' }, platform: 'win32' }),
    join('C:\\Users\\Test\\AppData\\Local', '@daexdesktop-updater'),
  );
  assert.equal(resolveUpdaterCacheDir({ resourcesPath: dir, env: { LOCALAPPDATA: 'C:\\Local' }, platform: 'darwin' }), null);
});

test('reconcileUpdaterBlockmapCache 精准保留匹配块映射并清理错位/损坏缓存', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-updater-cache-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const blockmapPath = join(dir, 'current.blockmap');
  const installerPath = join(dir, 'installer.exe');
  const makeBlockmap = (sizes: number[], offset = 0) =>
    gzipSync(JSON.stringify({ version: '2', files: [{ name: 'file', offset, sizes, checksums: sizes.map((_, i) => `sum-${i}`) }] }));

  assert.equal(reconcileUpdaterBlockmapCache(dir), 'missing');

  // 仅有旧 current.blockmap 没有 installer.exe
  writeFileSync(blockmapPath, makeBlockmap([10, 20]));
  assert.equal(reconcileUpdaterBlockmapCache(dir), 'pruned-no-installer');
  assert.equal(existsSync(blockmapPath), false);

  // installer.exe 与 current.blockmap 字节数完全匹配 -> 保留
  writeFileSync(installerPath, Buffer.alloc(30));
  writeFileSync(blockmapPath, makeBlockmap([10, 20]));
  assert.equal(reconcileUpdaterBlockmapCache(dir), 'valid');
  assert.equal(existsSync(blockmapPath), true);

  // 手动覆盖安装刷新了 installer.exe，但 current.blockmap 仍停留在旧版本尺寸 -> 清理旧 blockmap，保留 installer.exe
  writeFileSync(installerPath, Buffer.alloc(35));
  assert.equal(reconcileUpdaterBlockmapCache(dir), 'pruned-size-mismatch');
  assert.equal(existsSync(blockmapPath), false);
  assert.equal(existsSync(installerPath), true);

  // 损坏的 gzip / JSON -> 清理
  writeFileSync(blockmapPath, Buffer.from('corrupt-bytes'));
  assert.equal(reconcileUpdaterBlockmapCache(dir), 'pruned-corrupt');
  assert.equal(existsSync(blockmapPath), false);
});

test('downloadUpdate 在下载前清理失配 blockmap，并在回退全量下载时将 incremental 置为 false', async (t) => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'daex-updater-dl-'));
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }));
  const blockmapPath = join(cacheDir, 'current.blockmap');
  const installerPath = join(cacheDir, 'installer.exe');
  writeFileSync(installerPath, Buffer.alloc(100));
  writeFileSync(
    blockmapPath,
    gzipSync(JSON.stringify({ version: '2', files: [{ name: 'file', offset: 0, sizes: [50, 30], checksums: ['a', 'b'] }] })),
  );

  let blockmapExistedAtDownloadStart = true;
  const fake = new FakeAutoUpdater();
  fake.availableFiles = [{ size: 145_000_000 }];
  const observed: Array<{ status: string; incremental: boolean; total: number }> = [];
  const updater = new DesktopUpdater({
    currentVersion: '0.2.32',
    isPackaged: true,
    cacheDir,
    updater: fake,
    onStateChange: (s) => observed.push({ status: s.status, incremental: s.incremental, total: s.progress?.total ?? 0 }),
  });

  await updater.checkForUpdates();
  fake.downloadUpdate = async () => {
    blockmapExistedAtDownloadStart = existsSync(blockmapPath);
    // 先模拟真正增量下载小块（保持 incremental: true）
    fake.emit('download-progress', { percent: 50, transferred: 600_000, total: 1_200_000, bytesPerSecond: 500_000 });
    assert.equal(updater.getState().incremental, true);
    // 再模拟 electron-updater 日志提示回退全量下载 -> 立刻切换 incremental: false
    fake.logger?.error('Cannot download differentially, fallback to full download: Error: ERR_CHECKSUM_MISMATCH');
    assert.equal(updater.getState().incremental, false);
    fake.emit('download-progress', { percent: 10, transferred: 14_500_000, total: 145_000_000, bytesPerSecond: 1_000_000 });
    fake.emit('update-downloaded', { version: '0.2.5' });
  };

  const finalState = await updater.downloadUpdate();
  assert.equal(blockmapExistedAtDownloadStart, false, 'downloadUpdate 执行前必须先清掉尺寸失配的旧 current.blockmap');
  assert.equal(existsSync(installerPath), true);
  assert.equal(finalState.status, 'downloaded');
  assert.equal(finalState.incremental, false);
  assert.ok(observed.some((e) => e.status === 'downloading' && e.incremental === true && e.total === 1_200_000));
  assert.ok(observed.some((e) => e.status === 'downloading' && e.incremental === false && e.total === 145_000_000));
});
