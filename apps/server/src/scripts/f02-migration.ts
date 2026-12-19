/**
 * TAN-11081 (F02) 迁移/回滚运维入口。
 *
 *   node apps/server/src/scripts/f02-migration.ts inventory
 *   node apps/server/src/scripts/f02-migration.ts backup
 *   node apps/server/src/scripts/f02-migration.ts verify
 *   node apps/server/src/scripts/f02-migration.ts rollback-logical --confirm
 *   node apps/server/src/scripts/f02-migration.ts restore --from <snapshot.db> --confirm
 *
 * 不打印凭据；只输出表计数、迁移名与快照路径。
 */
import { resolve } from 'node:path';
import { closeDatabase, openDatabase, resolveDbPath } from '../db/client.ts';
import {
  restoreDatabaseSnapshot,
  rollbackLegacyDerived,
  verifyLegacyMigration,
} from '../db/legacy-migration.ts';
import { backupDatabaseSync } from './backup.ts';

function usage(): never {
  throw new Error(
    '用法：f02-migration.ts <inventory|backup|verify|rollback-logical|restore> [--from <snapshot.db>] [--confirm]',
  );
}

const [command, ...rest] = process.argv.slice(2);
if (!command) usage();

const flag = (name: string): string | undefined => {
  const index = rest.indexOf(name);
  return index >= 0 ? rest[index + 1] : undefined;
};
const confirmed = rest.includes('--confirm');

switch (command) {
  case 'inventory':
  case 'verify': {
    const handle = openDatabase();
    try {
      const report = verifyLegacyMigration(handle);
      console.log(JSON.stringify(report, null, 2));
      if (command === 'verify' && !report.ok) process.exitCode = 1;
    } finally {
      closeDatabase(handle);
    }
    break;
  }
  case 'backup': {
    const handle = openDatabase();
    try {
      console.log(JSON.stringify({ snapshot: backupDatabaseSync(handle) }));
    } finally {
      closeDatabase(handle);
    }
    break;
  }
  case 'rollback-logical': {
    if (!confirmed) throw new Error('逻辑回滚需显式传 --confirm');
    const handle = openDatabase();
    try {
      console.log(JSON.stringify(rollbackLegacyDerived(handle), null, 2));
    } finally {
      closeDatabase(handle);
    }
    break;
  }
  case 'restore': {
    if (!confirmed) throw new Error('快照恢复需显式传 --confirm（先停止 server/桌面端）');
    const from = flag('--from');
    if (!from) throw new Error('restore 需要 --from <snapshot.db>');
    restoreDatabaseSnapshot(resolveDbPath(), resolve(from));
    console.log(JSON.stringify({ restoredFrom: resolve(from), dbPath: resolveDbPath() }));
    break;
  }
  default:
    usage();
}
