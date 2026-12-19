import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase, openDatabase } from '../db/client.ts';
import { migrateDatabase } from '../db/migrate.ts';
import { backupDatabase } from './backup.ts';

test('backupDatabase：生成快照并清理 7 天前的旧快照', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-backup-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const backupDir = join(dir, 'backups');
  const oldPath = join(backupDir, 'daex-old.db');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(backupDir, { recursive: true });
  writeFileSync(oldPath, 'old');
  const eightDaysAgo = (Date.now() - 8 * 24 * 60 * 60 * 1000) / 1000;
  utimesSync(oldPath, eightDaysAgo, eightDaysAgo);

  try {
    const snapshot = await backupDatabase(handle, backupDir, 7);
    const files = readdirSync(backupDir);
    assert.equal(files.includes('daex-old.db'), false, '8 天前的快照必须被清理');
    assert.equal(files.includes(snapshot.split(/[\\/]/).pop()!), true, '新快照应存在');
  } finally {
    closeDatabase(handle);
  }
});