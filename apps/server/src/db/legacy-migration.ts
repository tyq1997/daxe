/**
 * TAN-11081 (F02)：历史库迁移的校验、逻辑回滚与快照恢复。
 *
 * 迁移本体在 drizzle/0051_legacy_history_migration.sql（随 migrateDatabase 自动执行）。
 * 本模块只做「升级后校验」与「回滚辅助」，不负责解密或写任何凭据明文。
 */

import { copyFileSync, existsSync, rmSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import type { DbHandle } from './client.ts';

export const LEGACY_MIGRATION_NAME = '0051_legacy_history_migration.sql';

const MODEL_PREFIX = 'legacy-model:';
const AGENT_PREFIX = 'legacy-agent:';
const RUN_PREFIX = 'legacy-run:';
const RUN_EVENT_PREFIX = 'legacy-run-event:';

function count(sqlite: Database.Database, sql: string): number {
  return (sqlite.prepare(sql).get() as { n: number }).n;
}

function hasTable(sqlite: Database.Database, table: string): boolean {
  return Boolean(
    sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
  );
}

export interface LegacyMigrationVerification {
  applied: boolean;
  legacy: {
    providerSettings: number;
    keys: number;
    agents: number;
    runs: number;
    runEvents: number;
  };
  derived: {
    modelConnections: number;
    agentConnections: number;
    historyEvents: number;
    ledger: number;
  };
  /** 有可用配置+凭据、但没有派生连接的旧 provider 列表。 */
  missingModelConnections: string[];
  issues: string[];
  ok: boolean;
}

/** 升级后校验：旧数据仍在、派生行齐全、外键无违规。 */
export function verifyLegacyMigration(handle: DbHandle): LegacyMigrationVerification {
  const { sqlite } = handle;
  const applied = Boolean(
    sqlite.prepare('SELECT 1 FROM schema_migrations WHERE name = ?').get(LEGACY_MIGRATION_NAME),
  );
  const legacy = {
    providerSettings: count(sqlite, 'SELECT COUNT(*) AS n FROM provider_settings'),
    keys: count(sqlite, 'SELECT COUNT(*) AS n FROM keys'),
    agents: count(sqlite, 'SELECT COUNT(*) AS n FROM agents'),
    runs: count(sqlite, 'SELECT COUNT(*) AS n FROM runs'),
    runEvents: count(sqlite, 'SELECT COUNT(*) AS n FROM run_events'),
  };
  const derived = {
    modelConnections: hasTable(sqlite, 'model_connections')
      ? (sqlite
          .prepare('SELECT COUNT(*) AS n FROM model_connections WHERE id LIKE ?')
          .get(`${MODEL_PREFIX}%`) as { n: number }).n
      : 0,
    agentConnections: hasTable(sqlite, 'agent_connections')
      ? (sqlite
          .prepare('SELECT COUNT(*) AS n FROM agent_connections WHERE id LIKE ?')
          .get(`${AGENT_PREFIX}%`) as { n: number }).n
      : 0,
    historyEvents: hasTable(sqlite, 'agent_connection_events')
      ? (sqlite
          .prepare('SELECT COUNT(*) AS n FROM agent_connection_events WHERE id LIKE ? OR id LIKE ?')
          .get(`${RUN_PREFIX}%`, `${RUN_EVENT_PREFIX}%`) as { n: number }).n
      : 0,
    ledger: hasTable(sqlite, 'legacy_migration_ledger')
      ? count(sqlite, 'SELECT COUNT(*) AS n FROM legacy_migration_ledger')
      : 0,
  };

  const missingModelConnections = hasTable(sqlite, 'model_connections')
    ? (
        sqlite
          .prepare(
            `SELECT s.provider AS provider FROM provider_settings AS s
             WHERE s.base_url <> '' AND s.model <> ''
               AND EXISTS (SELECT 1 FROM keys k WHERE k.provider = s.provider)
               AND NOT EXISTS (
                 SELECT 1 FROM model_connections mc
                 WHERE mc.name = 'legacy-' || s.provider
                   AND mc.credential_ref IN (SELECT k.id FROM keys k WHERE k.provider = s.provider)
               )`,
          )
          .all() as Array<{ provider: string }>
      ).map((row) => row.provider)
    : [];

  const issues: string[] = [];
  if (!applied) issues.push(`迁移 ${LEGACY_MIGRATION_NAME} 尚未应用`);
  for (const table of ['provider_settings', 'keys', 'agents', 'runs', 'run_events']) {
    if (!hasTable(sqlite, table)) issues.push(`旧表 ${table} 不存在（无法确认旧数据保留）`);
  }
  if (applied && !hasTable(sqlite, 'legacy_migration_ledger')) issues.push('缺少 legacy_migration_ledger');
  for (const provider of missingModelConnections) {
    issues.push(`provider ${provider} 没有派生连接或凭据引用`);
  }
  const violations = sqlite.pragma('foreign_key_check') as unknown[];
  if (violations.length > 0) issues.push(`外键校验失败：${violations.length} 条`);

  return {
    applied,
    legacy,
    derived,
    missingModelConnections,
    issues,
    ok: issues.length === 0,
  };
}

export interface LegacyRollbackResult {
  modelConnections: number;
  agentConnections: number;
  historyEvents: number;
  platformReverted: number;
  ledger: number;
  migrationMarkedPending: boolean;
}

/**
 * 逻辑回滚：只删除 0051 产生的派生行并把推导出的 platform_id 还原为 NULL。
 * 旧表 provider_settings/keys/agents/runs/run_events 完全不动。
 * 注意：这是「旧客户端可读」的快速回滚；精确回滚请用快照恢复（restoreDatabaseSnapshot）。
 */
export function rollbackLegacyDerived(handle: DbHandle): LegacyRollbackResult {
  const { sqlite } = handle;
  return sqlite.transaction(() => {
    const historyEvents = (
      sqlite
        .prepare('DELETE FROM agent_connection_events WHERE id LIKE ? OR id LIKE ?')
        .run(`${RUN_PREFIX}%`, `${RUN_EVENT_PREFIX}%`).changes
    );
    const agentConnections = (
      sqlite.prepare('DELETE FROM agent_connections WHERE id LIKE ?').run(`${AGENT_PREFIX}%`).changes
    );
    const modelConnections = (
      sqlite.prepare('DELETE FROM model_connections WHERE id LIKE ?').run(`${MODEL_PREFIX}%`).changes
    );
    let platformReverted = 0;
    if (hasTable(sqlite, 'legacy_migration_ledger')) {
      const derivedPlatforms = sqlite
        .prepare("SELECT source_id AS sourceId, target_id AS targetId FROM legacy_migration_ledger WHERE kind = 'agent-platform'")
        .all() as Array<{ sourceId: string; targetId: string }>;
      const revert = sqlite.prepare('UPDATE agents SET platform_id = NULL WHERE id = ? AND platform_id = ?');
      for (const row of derivedPlatforms) {
        platformReverted += revert.run(row.sourceId, row.targetId).changes;
      }
    }
    const ledger = sqlite.prepare('DELETE FROM legacy_migration_ledger').run().changes;
    sqlite.prepare('DELETE FROM schema_migrations WHERE name = ?').run(LEGACY_MIGRATION_NAME);
    return {
      modelConnections,
      agentConnections,
      historyEvents,
      platformReverted,
      ledger,
      migrationMarkedPending: true,
    };
  })();
}

/**
 * 物理回滚：用快照覆盖当前数据库文件。调用前必须停止 server/桌面端，避免 WAL 写入竞争。
 * 快照先做 integrity_check 与关键旧表检查，避免把损坏文件写回。
 */
export function restoreDatabaseSnapshot(dbPath: string, snapshotPath: string): void {
  const snapshot = resolve(snapshotPath);
  if (!existsSync(snapshot) || extname(snapshot) !== '.db') {
    throw new Error(`快照不存在或不是 .db 文件：${snapshotPath}`);
  }
  const probe = new Database(snapshot, { readonly: true });
  try {
    if (probe.pragma('integrity_check', { simple: true }) !== 'ok') {
      throw new Error('快照 integrity_check 未通过，拒绝恢复');
    }
    for (const table of ['agents', 'runs', 'run_events', 'keys']) {
      if (!probe.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) {
        throw new Error(`快照缺少关键旧表 ${table}，拒绝恢复`);
      }
    }
  } finally {
    probe.close();
  }
  const target = resolve(dbPath);
  // 先写临时副本再替换；无论 Windows 还是 POSIX 都不依赖跨设备 rename。
  const temp = `${target}.restore-${randomUUID().slice(0, 8)}.tmp`;
  try {
    copyFileSync(snapshot, temp);
    rmSync(target, { force: true });
    copyFileSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
  for (const suffix of ['-wal', '-shm']) rmSync(`${target}${suffix}`, { force: true });
}
