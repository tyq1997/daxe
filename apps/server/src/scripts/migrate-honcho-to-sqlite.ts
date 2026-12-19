#!/usr/bin/env node
/**
 * TAN-11226：旧 Honcho → 内置 SQLite 一键迁移 CLI。
 *
 * 用法：
 *   node --import tsx apps/server/src/scripts/migrate-honcho-to-sqlite.ts --team team-dcl
 *   pnpm --filter @daex/server memory:migrate -- --all-teams
 *
 * 读取记忆引擎配置中保存的 Honcho URL/API Key（或 DAEX_HONCHO_* 环境变量），
 * 遍历团队/项目/个人 workspace 的全部 sessions/messages，幂等写入 memory_entries + memory_fts，
 * 成功后自动把持久化的引擎模式切回 builtin。
 */
import { resolve } from 'node:path';
import { closeDatabase, openDatabase, resolveDbPath } from '../db/client.ts';
import { migrateDatabase } from '../db/migrate.ts';
import { MemoryEngine } from '../modules/agent-memory/memory-engine.ts';
import { SecretVault } from '../modules/secrets/vault.ts';

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  return value && !value.startsWith('--') ? value : undefined;
}

function options(args: string[], name: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === name && args[index + 1] && !args[index + 1]!.startsWith('--')) {
      values.push(args[index + 1]!);
    }
  }
  return values;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const env = process.env;
  const dbPath = resolve(options(args, '--db')[0] ?? resolveDbPath(env));
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const batchSize = Number(option(args, '--batch-size') ?? 200);
  let teamIds = options(args, '--team');
  if (args.includes('--all-teams')) {
    teamIds = (handle.sqlite.prepare('SELECT id FROM teams ORDER BY id').all() as Array<{ id: string }>)
      .map((row) => row.id);
  }
  if (!teamIds.length) {
    console.error('用法：migrate-honcho-to-sqlite.ts --team <teamId> [--team ...] | --all-teams [--batch-size 200] [--db path]');
    process.exitCode = 2;
    closeDatabase(handle);
    return;
  }

  let vault: SecretVault | undefined;
  const getVault = () => vault ??= new SecretVault(handle, {
    ...(env['DAEX_MASTER_KEY_PATH']?.trim() ? { masterKeyPath: env['DAEX_MASTER_KEY_PATH']!.trim() } : {}),
  });
  const engine = new MemoryEngine({
    db: () => handle,
    env,
    vault: getVault,
  });

  let failed = false;
  for (const teamId of [...new Set(teamIds)]) {
    try {
      console.error(`[memory-migrate] 开始迁移团队 ${teamId} …`);
      const stats = await engine.migrateFromHoncho(teamId, {
        batchSize: Number.isFinite(batchSize) && batchSize > 0 ? batchSize : 200,
        onProgress: (progress) => {
          console.error(`[memory-migrate] ${progress.workspaceTeamId}: 会话 ${progress.sessionsMigrated}/${progress.sessionsScanned}，新增消息 ${progress.messagesMigrated}，重复跳过 ${progress.duplicatesSkipped}`);
        },
      });
      console.log(JSON.stringify(stats));
    } catch (error) {
      failed = true;
      console.error(`[memory-migrate] 团队 ${teamId} 迁移失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  engine.close();
  closeDatabase(handle);
  if (failed) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
