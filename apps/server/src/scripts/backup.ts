import { mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { closeDatabase, openDatabase, type DbHandle } from '../db/client.ts';

const SNAPSHOT_PREFIX = 'daex-';
const DAY_MS = 24 * 60 * 60 * 1000;

function snapshotPath(backupDir: string, tag: string): string {
  const stamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
  return resolve(backupDir, `${SNAPSHOT_PREFIX}${stamp}-${tag}.db`);
}

function cleanupSnapshots(backupDir: string, retentionDays: number): void {
  const cutoff = Date.now() - retentionDays * DAY_MS;
  for (const file of readdirSync(backupDir)) {
    if (!file.startsWith(SNAPSHOT_PREFIX) || !file.endsWith('.db')) continue;
    const full = resolve(backupDir, file);
    if (statSync(full).mtimeMs < cutoff) unlinkSync(full);
  }
}

/**
 * 生成一次 SQLite 快照，并清理超过 retentionDays 的旧快照。
 * 使用 better-sqlite3 的在线 backup，不阻塞现有读；备份前先 checkpoint WAL。
 */
export async function backupDatabase(
  handle: DbHandle,
  backupDir: string = resolve(dirname(handle.path), 'backups'),
  retentionDays = 7,
): Promise<string> {
  mkdirSync(backupDir, { recursive: true });
  handle.sqlite.pragma('wal_checkpoint(TRUNCATE)');

  const target = snapshotPath(backupDir, 'async');
  await handle.sqlite.backup(target);
  cleanupSnapshots(backupDir, retentionDays);
  return target;
}

/**
 * 同步快照（VACUUM INTO）：供桌面端启动迁移前的自动备份使用。
 * VACUUM INTO 在单条语句内产出一致性副本，包含 WAL 中已提交内容；不改动源库。
 */
export function backupDatabaseSync(
  handle: DbHandle,
  backupDir: string = resolve(dirname(handle.path), 'backups'),
  retentionDays = 7,
): string {
  mkdirSync(backupDir, { recursive: true });
  const target = snapshotPath(backupDir, `pre-upgrade-${randomUUID().slice(0, 8)}`);
  const escaped = target.replaceAll("'", "''");
  handle.sqlite.exec(`VACUUM INTO '${escaped}'`);
  cleanupSnapshots(backupDir, retentionDays);
  return target;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  const handle = openDatabase();
  try {
    const snapshot = await backupDatabase(handle);
    console.log(`[db] 备份完成：${snapshot}`);
  } finally {
    closeDatabase(handle);
  }
}
