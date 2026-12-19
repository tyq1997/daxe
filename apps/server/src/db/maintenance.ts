/**
 * TAN-11229：SQLite 历史数据自动瘦身与冷启动加速。
 *
 * - 轮巡日志 `automation_patrol_log`：保留最近 N 天「或」每团队最近 K 条（两者并集），
 *   只删除既超过保留期又排在团队最近 K 条之外的历史行；
 * - `remote_chat_outbox`：只清理超过保留期且已终态（done/failed）的记录，连同图片/选项子表；
 * - `worker_relay_receipts`：清理 expires 已过的中继去重凭据记录；
 * - 每个删除批次后通过 setImmediate 让出事件循环，末尾执行增量回收、PASSIVE checkpoint 与 optimize。
 *
 * 默认策略只由服务监听端口后的低频调度器触发（首次延迟 60s，之后每 6 小时），
 * 绝不进入 `/health` 的冷启动同步链路。全部阈值都可被环境变量覆盖：
 * - DAEX_DB_MAINTENANCE=0 关闭；
 * - DAEX_DB_MAINTENANCE_INITIAL_DELAY_MS（默认 60000）
 * - DAEX_DB_MAINTENANCE_INTERVAL_MS（默认 6 小时）
 * - DAEX_DB_MAINTENANCE_BATCH_SIZE（默认 500）
 * - DAEX_PATROL_LOG_RETENTION_DAYS（默认 14）
 * - DAEX_PATROL_LOG_KEEP_PER_TEAM（默认 5000，0 表示不按条数保留）
 * - DAEX_REMOTE_CHAT_OUTBOX_RETENTION_DAYS（默认 7）
 * - DAEX_DB_MAINTENANCE_CONVERT=0 跳过旧库 auto_vacuum 的一次性闲时转换
 */
import { yieldToEventLoop } from '../lib/background-queue.ts';
import type { DbHandle } from './client.ts';

export const DAY_MS = 24 * 60 * 60 * 1000;

/** 每次维护最多回收的页数（每页大小取决于库，一般是 4KB）。 */
export const INCREMENTAL_VACUUM_PAGES_PER_RUN = 200;

export interface DatabaseMaintenanceSettings {
  enabled: boolean;
  initialDelayMs: number;
  intervalMs: number;
  batchSize: number;
  patrolLogRetentionDays: number;
  patrolLogKeepPerTeam: number;
  outboxRetentionDays: number;
  /** 已有库 auto_vacuum=0 时，在闲时维护里执行一次 VACUUM 以启用 INCREMENTAL。 */
  convertLegacyAutoVacuum: boolean;
}

export const DATABASE_MAINTENANCE_DEFAULTS: Readonly<DatabaseMaintenanceSettings> = Object.freeze({
  enabled: true,
  initialDelayMs: 60_000,
  intervalMs: 6 * 60 * 60 * 1000,
  batchSize: 500,
  patrolLogRetentionDays: 14,
  patrolLogKeepPerTeam: 5_000,
  outboxRetentionDays: 7,
  convertLegacyAutoVacuum: true,
});

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'on', 'yes'].includes(normalized)) return true;
  if (['0', 'false', 'off', 'no'].includes(normalized)) return false;
  return fallback;
}

function parsePositiveNumber(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInteger(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

/** 读取维护策略；非法/缺失的环境变量回退到默认值（默认开启）。 */
export function resolveDatabaseMaintenanceSettings(
  env: NodeJS.ProcessEnv = process.env,
): DatabaseMaintenanceSettings {
  const defaults = DATABASE_MAINTENANCE_DEFAULTS;
  return {
    enabled: parseBoolean(env['DAEX_DB_MAINTENANCE'], defaults.enabled),
    initialDelayMs: parsePositiveNumber(
      env['DAEX_DB_MAINTENANCE_INITIAL_DELAY_MS'],
      defaults.initialDelayMs,
    ),
    intervalMs: parsePositiveNumber(env['DAEX_DB_MAINTENANCE_INTERVAL_MS'], defaults.intervalMs),
    batchSize: Math.min(
      5_000,
      Math.max(
        1,
        Math.floor(parsePositiveNumber(env['DAEX_DB_MAINTENANCE_BATCH_SIZE'], defaults.batchSize)),
      ),
    ),
    patrolLogRetentionDays: parsePositiveNumber(
      env['DAEX_PATROL_LOG_RETENTION_DAYS'],
      defaults.patrolLogRetentionDays,
    ),
    patrolLogKeepPerTeam: parseNonNegativeInteger(
      env['DAEX_PATROL_LOG_KEEP_PER_TEAM'],
      defaults.patrolLogKeepPerTeam,
    ),
    outboxRetentionDays: parsePositiveNumber(
      env['DAEX_REMOTE_CHAT_OUTBOX_RETENTION_DAYS'],
      defaults.outboxRetentionDays,
    ),
    convertLegacyAutoVacuum: parseBoolean(
      env['DAEX_DB_MAINTENANCE_CONVERT'],
      defaults.convertLegacyAutoVacuum,
    ),
  };
}

export type MaintenanceBatchTable =
  'automation_patrol_log' | 'remote_chat_outbox' | 'worker_relay_receipts';

export interface RunDatabaseMaintenanceOptions {
  now?: () => number;
  /** 批次之间的让步函数，测试可注入；默认 setImmediate。 */
  yieldFn?: () => Promise<void>;
  batchSize?: number;
  patrolLogRetentionDays?: number;
  patrolLogKeepPerTeam?: number;
  outboxRetentionDays?: number;
  convertLegacyAutoVacuum?: boolean;
  signal?: AbortSignal;
  /** 每个实际删除批次完成后的进度回调（用于日志/测试断言）。 */
  onBatch?: (table: MaintenanceBatchTable, deleted: number) => void;
}

export interface MaintenanceResult {
  deleted: {
    patrolLogs: number;
    outbox: number;
    outboxImages: number;
    outboxOptions: number;
    relayReceipts: number;
  };
  batches: number;
  yields: number;
  aborted: boolean;
  autoVacuum: {
    modeBefore: number;
    modeAfter: number;
    converted: boolean;
  };
  incrementalVacuum: {
    executed: boolean;
    pagesBefore: number;
    pagesAfter: number;
    freedPages: number;
  };
  checkpoint: {
    executed: boolean;
    busy: number;
    log: number;
    checkpointed: number;
  };
  optimize: { executed: boolean };
  warnings: string[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 执行一轮低优先级历史数据清理并温和回收空间。
 *
 * 整个过程是同步 SQLite 调用拆成的小批次：每删除一批都 `await yieldFn()`（默认 setImmediate），
 * 让 HTTP 请求与定时器优先得到处理；不会在调用方不知情时执行长时间同步任务。
 */
export async function runDatabaseMaintenance(
  handle: DbHandle,
  options: RunDatabaseMaintenanceOptions = {},
): Promise<MaintenanceResult> {
  const defaults = DATABASE_MAINTENANCE_DEFAULTS;
  const nowMs = (options.now ?? Date.now)();
  const yieldFn = options.yieldFn ?? yieldToEventLoop;
  const batchSize = Math.min(
    5_000,
    Math.max(1, Math.floor(options.batchSize ?? defaults.batchSize)),
  );
  const patrolLogRetentionDays = options.patrolLogRetentionDays ?? defaults.patrolLogRetentionDays;
  const patrolLogKeepPerTeam = Math.max(
    0,
    Math.floor(options.patrolLogKeepPerTeam ?? defaults.patrolLogKeepPerTeam),
  );
  const outboxRetentionDays = options.outboxRetentionDays ?? defaults.outboxRetentionDays;
  const convertLegacyAutoVacuum =
    options.convertLegacyAutoVacuum ?? defaults.convertLegacyAutoVacuum;
  const signal = options.signal;
  const sqlite = handle.sqlite;

  const result: MaintenanceResult = {
    deleted: {
      patrolLogs: 0,
      outbox: 0,
      outboxImages: 0,
      outboxOptions: 0,
      relayReceipts: 0,
    },
    batches: 0,
    yields: 0,
    aborted: false,
    autoVacuum: { modeBefore: 0, modeAfter: 0, converted: false },
    incrementalVacuum: { executed: false, pagesBefore: 0, pagesAfter: 0, freedPages: 0 },
    checkpoint: { executed: false, busy: 0, log: 0, checkpointed: 0 },
    optimize: { executed: false },
    warnings: [],
  };

  if (signal?.aborted) {
    result.aborted = true;
    return result;
  }

  const tableExists = (name: string): boolean =>
    Boolean(
      sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
    );

  result.autoVacuum.modeBefore = Number(sqlite.pragma('auto_vacuum', { simple: true }));

  const recordBatch = (table: MaintenanceBatchTable, deleted: number): void => {
    result.batches += 1;
    options.onBatch?.(table, deleted);
  };

  // ── 1. 轮巡日志：保留最近 N 天或每团队最近 K 条（并集） ─────────────────────
  if (tableExists('automation_patrol_log')) {
    const cutoffIso = new Date(nowMs - patrolLogRetentionDays * DAY_MS).toISOString();
    const teams = sqlite
      .prepare('SELECT DISTINCT team_id AS teamId FROM automation_patrol_log')
      .all() as Array<{ teamId: string }>;
    const thresholdStmt = sqlite.prepare(
      'SELECT id FROM automation_patrol_log WHERE team_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?',
    );
    const deleteWithThreshold = sqlite.prepare(
      `DELETE FROM automation_patrol_log
        WHERE id IN (
          SELECT id FROM automation_patrol_log
           WHERE team_id = ? AND created_at < ? AND id < ?
           ORDER BY id ASC LIMIT ?
        )`,
    );
    const deleteWithoutThreshold = sqlite.prepare(
      `DELETE FROM automation_patrol_log
        WHERE id IN (
          SELECT id FROM automation_patrol_log
           WHERE team_id = ? AND created_at < ?
           ORDER BY id ASC LIMIT ?
        )`,
    );

    for (const { teamId } of teams) {
      if (signal?.aborted) {
        result.aborted = true;
        break;
      }
      let threshold: number | null;
      if (patrolLogKeepPerTeam === 0) {
        threshold = null;
      } else {
        const keepRow = thresholdStmt.get(teamId, patrolLogKeepPerTeam - 1) as
          { id: number } | undefined;
        // 该团队不足 K 条：全部属于“最近 K 条”，按保留规则不能删。
        if (!keepRow) continue;
        threshold = keepRow.id;
      }
      for (;;) {
        if (signal?.aborted) {
          result.aborted = true;
          break;
        }
        const changes =
          threshold === null
            ? deleteWithoutThreshold.run(teamId, cutoffIso, batchSize).changes
            : deleteWithThreshold.run(teamId, cutoffIso, threshold, batchSize).changes;
        if (changes === 0) break;
        result.deleted.patrolLogs += changes;
        recordBatch('automation_patrol_log', changes);
        await yieldFn();
        result.yields += 1;
      }
      if (result.aborted) break;
    }
  }

  // ── 2. 云聊队列：只清理终态且超过保留期的记录（连同图片/选项子表） ──────────
  if (!result.aborted && tableExists('remote_chat_outbox')) {
    // 老库可能还没有清理索引；缺索引时每批 SELECT 都要全表扫描，大表会退化成 O(n²)。
    // 放在闲时维护里一次性补建（IF NOT EXISTS，之后是空操作）。
    sqlite.exec(
      `CREATE INDEX IF NOT EXISTS idx_remote_chat_outbox_cleanup
         ON remote_chat_outbox (updated_at, id)
       WHERE status IN ('done', 'failed')`,
    );
    const cutoffIso = new Date(nowMs - outboxRetentionDays * DAY_MS).toISOString();
    const hasImages = tableExists('remote_chat_outbox_images');
    const hasOptions = tableExists('remote_chat_outbox_options');
    const selectIds = sqlite.prepare(
      `SELECT id FROM remote_chat_outbox
        WHERE status IN ('done', 'failed') AND updated_at < ?
        ORDER BY updated_at ASC, id ASC
        LIMIT ?`,
    );

    for (;;) {
      if (signal?.aborted) {
        result.aborted = true;
        break;
      }
      const rows = selectIds.all(cutoffIso, batchSize) as Array<{ id: string }>;
      if (rows.length === 0) break;
      const ids = rows.map((row) => row.id);
      const placeholders = ids.map(() => '?').join(',');
      let images = 0;
      let outboxOptions = 0;
      let removed = 0;
      const deleteBatch = sqlite.transaction(() => {
        if (hasImages) {
          images = sqlite
            .prepare(`DELETE FROM remote_chat_outbox_images WHERE outbox_id IN (${placeholders})`)
            .run(...ids).changes;
        }
        if (hasOptions) {
          outboxOptions = sqlite
            .prepare(`DELETE FROM remote_chat_outbox_options WHERE outbox_id IN (${placeholders})`)
            .run(...ids).changes;
        }
        // 再带一次终态条件：即便其它连接在并发写，也绝不删除 pending/running。
        removed = sqlite
          .prepare(
            `DELETE FROM remote_chat_outbox
              WHERE id IN (${placeholders}) AND status IN ('done', 'failed')`,
          )
          .run(...ids).changes;
      });
      deleteBatch();
      result.deleted.outboxImages += images;
      result.deleted.outboxOptions += outboxOptions;
      result.deleted.outbox += removed;
      recordBatch('remote_chat_outbox', removed);
      await yieldFn();
      result.yields += 1;
    }
  }

  // ── 3. 中继去重凭据：expires 已过（严格小于当前时间）才能删除 ───────────────
  if (!result.aborted && tableExists('worker_relay_receipts')) {
    sqlite.exec(
      'CREATE INDEX IF NOT EXISTS idx_worker_relay_receipts_expires ON worker_relay_receipts (expires)',
    );
    const deleteBatch = sqlite.prepare(
      `DELETE FROM worker_relay_receipts
        WHERE rowid IN (
          SELECT rowid FROM worker_relay_receipts WHERE expires < ? LIMIT ?
        )`,
    );
    for (;;) {
      if (signal?.aborted) {
        result.aborted = true;
        break;
      }
      const changes = deleteBatch.run(nowMs, batchSize).changes;
      if (changes === 0) break;
      result.deleted.relayReceipts += changes;
      recordBatch('worker_relay_receipts', changes);
      await yieldFn();
      result.yields += 1;
    }
  }

  if (result.aborted || signal?.aborted) {
    result.aborted = true;
    return result;
  }

  // ── 4. 增量回收 + 查询计划优化（始终在空闲维护末尾，不在冷启动路径） ───────
  // 已有库的 auto_vacuum 多半是 NONE：SQLite 规定 NONE→INCREMENTAL 必须跑一次 VACUUM，
  // 因此把它放在闲时维护里一次性完成（新库已在 openDatabase 建表前写好文件头）。
  if (result.autoVacuum.modeBefore !== 2 && convertLegacyAutoVacuum) {
    try {
      sqlite.pragma('auto_vacuum = INCREMENTAL');
      sqlite.exec('VACUUM');
      result.autoVacuum.converted = true;
    } catch (error) {
      result.warnings.push(`auto_vacuum convert: ${errorMessage(error)}`);
    }
  }
  result.autoVacuum.modeAfter = Number(sqlite.pragma('auto_vacuum', { simple: true }));

  try {
    const pagesBefore = Number(sqlite.pragma('page_count', { simple: true }));
    sqlite.pragma(`incremental_vacuum(${INCREMENTAL_VACUUM_PAGES_PER_RUN})`);
    const pagesAfter = Number(sqlite.pragma('page_count', { simple: true }));
    result.incrementalVacuum = {
      executed: true,
      pagesBefore,
      pagesAfter,
      freedPages: Math.max(0, pagesBefore - pagesAfter),
    };
  } catch (error) {
    result.warnings.push(`incremental_vacuum: ${errorMessage(error)}`);
  }

  try {
    const rows = sqlite.pragma('wal_checkpoint(PASSIVE)') as Array<{
      busy?: number;
      log?: number;
      checkpointed?: number;
    }>;
    const row = rows[0];
    result.checkpoint = {
      executed: true,
      busy: Number(row?.busy ?? 0),
      log: Number(row?.log ?? 0),
      checkpointed: Number(row?.checkpointed ?? 0),
    };
  } catch (error) {
    result.warnings.push(`wal_checkpoint: ${errorMessage(error)}`);
  }

  try {
    sqlite.pragma('optimize');
    result.optimize = { executed: true };
  } catch (error) {
    result.warnings.push(`optimize: ${errorMessage(error)}`);
  }

  return result;
}

export type DatabaseMaintenanceLogEvent = 'started' | 'completed' | 'failed';

export interface DatabaseMaintenanceSchedulerOptions {
  db: () => DbHandle;
  env?: NodeJS.ProcessEnv;
  initialDelayMs?: number;
  intervalMs?: number;
  batchSize?: number;
  patrolLogRetentionDays?: number;
  patrolLogKeepPerTeam?: number;
  outboxRetentionDays?: number;
  convertLegacyAutoVacuum?: boolean;
  now?: () => number;
  yieldFn?: () => Promise<void>;
  log?: (
    event: DatabaseMaintenanceLogEvent,
    detail: { result?: MaintenanceResult; error?: string },
  ) => void;
  /** 可选：把整轮维护放进已有的低优先级串行后台队列（与其他后台写互斥/串行）。 */
  enqueue?: (task: () => Promise<MaintenanceResult>) => Promise<MaintenanceResult>;
}

export interface DatabaseMaintenanceScheduler {
  /** 启动首次定时（默认 60s 后）并在完成后每 intervalMs 再跑一轮；重复调用幂等。 */
  start(): void;
  /** 停止后续调度，并等待/中止进行中的一轮（用于优雅关闭/测试）。 */
  stop(): Promise<void>;
  /** 立即跑一轮（tests/运维自检）；已在进行中则复用同一个 Promise。 */
  runNow(): Promise<MaintenanceResult | undefined>;
}

/**
 * 低频后台维护调度器：`start()` 只挂一个 unref 定时器，不做任何数据库工作。
 * 因此放在 Fastify `onListen` 钩子里也不会拖慢监听与 `/health`。
 */
export function createDatabaseMaintenanceScheduler(
  options: DatabaseMaintenanceSchedulerOptions,
): DatabaseMaintenanceScheduler {
  const settings = resolveDatabaseMaintenanceSettings(options.env ?? process.env);
  const initialDelayMs = Math.max(0, options.initialDelayMs ?? settings.initialDelayMs);
  const intervalMs = Math.max(1, options.intervalMs ?? settings.intervalMs);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let started = false;
  let stopped = false;
  let inFlight: Promise<MaintenanceResult | undefined> | undefined;

  const runOnce = (): Promise<MaintenanceResult | undefined> => {
    if (inFlight) return inFlight;
    const run = (async (): Promise<MaintenanceResult | undefined> => {
      // 让出到微任务，确保下面的 finally 不会在本轮赋值 inFlight 之前同步清掉它。
      await Promise.resolve();
      if (stopped) return undefined;
      options.log?.('started', {});
      try {
        const db = options.db();
        const task = (): Promise<MaintenanceResult> =>
          runDatabaseMaintenance(db, {
            now: options.now,
            yieldFn: options.yieldFn,
            batchSize: options.batchSize ?? settings.batchSize,
            patrolLogRetentionDays:
              options.patrolLogRetentionDays ?? settings.patrolLogRetentionDays,
            patrolLogKeepPerTeam: options.patrolLogKeepPerTeam ?? settings.patrolLogKeepPerTeam,
            outboxRetentionDays: options.outboxRetentionDays ?? settings.outboxRetentionDays,
            convertLegacyAutoVacuum:
              options.convertLegacyAutoVacuum ?? settings.convertLegacyAutoVacuum,
            signal: controller.signal,
          });
        const result = options.enqueue ? await options.enqueue(task) : await task();
        options.log?.('completed', { result });
        return result;
      } catch (error) {
        options.log?.('failed', { error: errorMessage(error) });
        return undefined;
      }
    })().finally(() => {
      inFlight = undefined;
    });
    inFlight = run;
    return run;
  };

  const schedule = (delayMs: number): void => {
    if (stopped) return;
    timer = setTimeout(
      () => {
        timer = undefined;
        if (stopped) return;
        void runOnce().finally(() => {
          if (!stopped) schedule(intervalMs);
        });
      },
      Math.max(0, delayMs),
    );
    timer.unref();
  };

  return {
    start(): void {
      if (started || stopped) return;
      started = true;
      schedule(initialDelayMs);
    },
    async stop(): Promise<void> {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      controller.abort();
      if (inFlight) await inFlight;
    },
    runNow(): Promise<MaintenanceResult | undefined> {
      if (stopped) return Promise.resolve(undefined);
      return runOnce();
    },
  };
}
