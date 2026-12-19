/**
 * TAN-11027：调度 Agent 与周期同步。
 *
 * - 配置按团队/项目隔离，绑定一个已接入的 Agent；
 * - tick 只处理到期的配置，租约保证同一配置同时只有一轮；
 * - 每轮用 (configId, 时间窗) 唯一键去重；失败的窗口允许同窗重试，成功才推进游标；
 * - 快照 + content hash 跳过未变事项，cursor 支持重启后续跑与离线恢复；
 * - 暂停只阻止新轮次，不影响已启动轮次的收尾。
 */
import { createHash, randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import { issueContentVersion } from './fingerprint.ts';

export type ScheduleScope = 'team' | 'project';

/**
 * conditions 支持：states / priorities / projectId / labelIds / query / maxItems。
 * projectId 与 labelIds 是「项目及标签范围」的真实筛选条件，不是给 Agent 的自然语言提示。
 */
export interface ScheduleConfigInput {
  scope: ScheduleScope;
  refId: string;
  agentId: string;
  goal?: string;
  conditions?: Record<string, unknown>;
  frequencySeconds: number;
}

export interface ScheduleSnapshotItem {
  issueId: string;
  identifier: string;
  version: number;
  hash: string;
  updatedAt: string;
}

/** 固定快照：key 由 configId + 排序后的事项版本/内容指纹决定，重复调用结果一致。 */
export interface ScheduleSnapshot {
  key: string;
  configId: string;
  scope: ScheduleScope;
  refId: string;
  agentId: string;
  cursor: string;
  nextCursor: string;
  scanned: number;
  items: ScheduleSnapshotItem[];
}

export interface ScheduleConfigView {
  id: string;
  scope: ScheduleScope;
  refId: string;
  agentId: string;
  goal: string | null;
  conditions: Record<string, unknown>;
  frequencySeconds: number;
  paused: boolean;
  nextRunAt: string | null;
  cursor: string;
  version: number;
}

export interface ScheduleRunView {
  id: string;
  configId: string;
  scope: ScheduleScope;
  refId: string;
  state: 'running' | 'succeeded' | 'skipped' | 'failed';
  changed: number;
  delivered: number;
  cursor: string;
  detail: string | null;
  startedAt: string;
  finishedAt: string | null;
}

interface ConfigRow extends ScheduleConfigView {
  leaseUntil: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ScheduleDeliveryResult {
  /** 本轮收到 Worker 领取确认（runId）的事项。 */
  delivered: string[];
  failed: string[];
  /** 已登记但尚未被 Worker 真实领取的事项；游标必须等待。 */
  pending?: string[];
  /** 实时资格拒绝的事项：不写指派/run/队列/调度状态，不计为投递失败。 */
  skipped?: string[];
  /** 已确认事项对应的真实 Worker runId，用于持久化交付凭据。 */
  deliveredRuns?: Record<string, string>;
  detail?: string;
}

export interface ScheduleOptions {
  now?: () => Date;
  /** 真实投递到调度 Agent；未接线时变更事项一律视为交付失败，不推进游标。 */
  deliver?: (config: ScheduleConfigView, issueIds: string[]) => ScheduleDeliveryResult;
}

const CONFIG_COLUMNS = `id, scope, ref_id AS refId, agent_id AS agentId, goal, conditions,
  frequency_seconds AS frequencySeconds, paused, next_run_at AS nextRunAt,
  lease_until AS leaseUntil, cursor, created_at AS createdAt, updated_at AS updatedAt, version`;
const RUN_COLUMNS = `id, config_id AS configId, scope, ref_id AS refId, state, changed, delivered, cursor,
  detail, started_at AS startedAt, finished_at AS finishedAt`;

export class ScheduleService {
  private readonly handle: DbHandle;
  private readonly now: () => Date;
  private readonly deliver?: ScheduleOptions['deliver'];
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(handle: DbHandle, options: ScheduleOptions = {}) {
    this.handle = handle;
    this.now = options.now ?? (() => new Date());
    this.deliver = options.deliver;
  }

  private get sqlite() {
    return this.handle.sqlite;
  }

  private iso(): string {
    return this.now().toISOString();
  }

  private view(row: ConfigRow): ScheduleConfigView {
    return {
      id: row.id,
      scope: row.scope,
      refId: row.refId,
      agentId: row.agentId,
      goal: row.goal,
      conditions: JSON.parse(row.conditions as unknown as string) as Record<string, unknown>,
      frequencySeconds: row.frequencySeconds,
      paused: Boolean(row.paused),
      nextRunAt: row.nextRunAt,
      cursor: row.cursor,
      version: row.version,
    };
  }

  private row(scope: ScheduleScope, refId: string): ConfigRow | undefined {
    return this.sqlite
      .prepare(`SELECT ${CONFIG_COLUMNS} FROM schedule_configs WHERE scope = ? AND ref_id = ?`)
      .get(scope, refId) as ConfigRow | undefined;
  }

  list(scope?: ScheduleScope, refId?: string): ScheduleConfigView[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (scope) { clauses.push('scope = ?'); params.push(scope); }
    if (refId) { clauses.push('ref_id = ?'); params.push(refId); }
    const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.sqlite.prepare(`SELECT ${CONFIG_COLUMNS} FROM schedule_configs${where} ORDER BY updated_at DESC`).all(...params) as ConfigRow[];
    return rows.map((row) => this.view(row));
  }

  get(scope: ScheduleScope, refId: string): ScheduleConfigView | null {
    const row = this.row(scope, refId);
    return row ? this.view(row) : null;
  }

  upsert(input: ScheduleConfigInput): ScheduleConfigView {
    if (input.scope !== 'team' && input.scope !== 'project') throw appError('VALIDATION_ERROR', 'scope 必须是 team 或 project');
    if (!Number.isInteger(input.frequencySeconds) || input.frequencySeconds < 30 || input.frequencySeconds > 86400) {
      throw appError('VALIDATION_ERROR', '频率需在 30–86400 秒之间');
    }
    const targetTable = input.scope === 'team' ? 'teams' : 'projects';
    if (!this.sqlite.prepare(`SELECT 1 FROM ${targetTable} WHERE id = ?`).get(input.refId)) {
      throw appError('NOT_FOUND', '团队或项目不存在');
    }
    if (!this.sqlite.prepare('SELECT 1 FROM agents WHERE id = ?').get(input.agentId)) {
      throw appError('NOT_FOUND', '调度 Agent 不存在');
    }
    const owned = input.scope === 'team'
      ? this.sqlite.prepare('SELECT 1 FROM agents WHERE id = ? AND team_id = ?').get(input.agentId, input.refId)
      : this.sqlite.prepare(
          `SELECT 1 FROM agents a WHERE a.id = ? AND (
             EXISTS (SELECT 1 FROM project_teams pt WHERE pt.project_id = ? AND pt.team_id = a.team_id)
             OR EXISTS (SELECT 1 FROM projects p WHERE p.id = ? AND p.team_id = a.team_id
                        AND NOT EXISTS (SELECT 1 FROM project_teams pt2 WHERE pt2.project_id = p.id))
           )`,
        ).get(input.agentId, input.refId, input.refId);
    if (!owned) {
      throw appError('VALIDATION_ERROR', '调度 Agent 必须属于该团队或项目');
    }
    const parsed = parseConditions(input.conditions ?? {});
    if (parsed.projectId && input.scope === 'project' && parsed.projectId !== input.refId) {
      throw appError('VALIDATION_ERROR', '项目范围必须与配置的项目一致');
    }
    if (parsed.projectId && input.scope === 'team') {
      const belongs = this.sqlite.prepare(
        `SELECT 1 FROM projects p WHERE p.id = ? AND (
           p.team_id = ? OR EXISTS (SELECT 1 FROM project_teams pt WHERE pt.project_id = p.id AND pt.team_id = ?))`,
      ).get(parsed.projectId, input.refId, input.refId);
      if (!belongs) throw appError('VALIDATION_ERROR', '项目范围不属于该团队');
    }
    for (const labelId of parsed.labelIds) {
      if (!this.sqlite.prepare('SELECT 1 FROM labels WHERE id = ?').get(labelId)) {
        throw appError('VALIDATION_ERROR', `标签不存在：${labelId}`);
      }
    }
    const existing = this.row(input.scope, input.refId);
    const at = this.iso();
    const conditions = JSON.stringify(parsed);
    if (existing) {
      this.sqlite.prepare(
        `UPDATE schedule_configs SET agent_id = ?, goal = ?, conditions = ?, frequency_seconds = ?,
          next_run_at = ?, version = version + 1, updated_at = ? WHERE id = ?`,
      ).run(
        input.agentId,
        input.goal ?? null,
        conditions,
        input.frequencySeconds,
        existing.nextRunAt ?? new Date(this.now().getTime() + input.frequencySeconds * 1000).toISOString(),
        at,
        existing.id,
      );
    } else {
      this.sqlite.prepare(
        `INSERT INTO schedule_configs (id, scope, ref_id, agent_id, goal, conditions, frequency_seconds,
          paused, next_run_at, lease_until, cursor, created_at, updated_at, version)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, '', ?, ?, 1)`,
      ).run(
        randomUUID(),
        input.scope,
        input.refId,
        input.agentId,
        input.goal ?? null,
        conditions,
        input.frequencySeconds,
        new Date(this.now().getTime() + input.frequencySeconds * 1000).toISOString(),
        at,
        at,
      );
    }
    return this.get(input.scope, input.refId)!;
  }

  pause(scope: ScheduleScope, refId: string, paused: boolean): ScheduleConfigView {
    const existing = this.row(scope, refId);
    if (!existing) throw appError('NOT_FOUND', '调度配置不存在');
    this.sqlite.prepare('UPDATE schedule_configs SET paused = ?, updated_at = ?, version = version + 1 WHERE id = ?')
      .run(paused ? 1 : 0, this.iso(), existing.id);
    return this.get(scope, refId)!;
  }

  /** 手动立即运行一轮；暂停只阻止自动轮次，不阻止显式操作。 */
  runNow(scope: ScheduleScope, refId: string): ScheduleRunView {
    const config = this.row(scope, refId);
    if (!config) throw appError('NOT_FOUND', '调度配置不存在');
    // 与 tick 使用同一去重键：待 Worker 领取的运行记录可以在下一轮继续执行/确认。
    return this.execute(config, this.dedupeKey(config));
  }

  private dedupeKey(config: ConfigRow): string {
    return `${config.id}:${config.nextRunAt ?? 'recover'}`;
  }

  /** 到期调度；返回本轮实际执行/跳过的配置数。 */
  /** allowed 为空集合时只处理授权范围内的配置；不传则处理全部（仅内部/管理员）。 */
  tick(allowed?: Set<string>): { processed: number; skipped: number; runs: ScheduleRunView[] } {
    const now = this.iso();
    const due = this.sqlite.prepare(
      `SELECT ${CONFIG_COLUMNS} FROM schedule_configs WHERE paused = 0 AND (next_run_at IS NULL OR next_run_at <= ?)`,
    ).all(now) as ConfigRow[];
    const inScope = allowed
      ? due.filter((config) => allowed.has(`${config.scope}:${config.refId}`))
      : due;
    let processed = 0;
    let skipped = 0;
    const runs: ScheduleRunView[] = [];
    for (const config of inScope) {
      if (config.leaseUntil && config.leaseUntil > now) { skipped += 1; continue; }
      // 同一时间窗重试只处理一次；running 表示还在等 Worker 领取确认，必须继续执行。
      const dedupeKey = this.dedupeKey(config);
      const previous = this.sqlite.prepare('SELECT state FROM schedule_runs WHERE dedupe_key = ?').get(dedupeKey) as
        | { state: ScheduleRunView['state'] }
        | undefined;
      if (previous && previous.state !== 'running' && previous.state !== 'failed') {
        this.sqlite.prepare('UPDATE schedule_configs SET next_run_at = ?, lease_until = NULL WHERE id = ?')
          .run(new Date(this.now().getTime() + config.frequencySeconds * 1000).toISOString(), config.id);
        skipped += 1;
        continue;
      }
      runs.push(this.execute(config, dedupeKey));
      processed += 1;
    }
    return { processed, skipped, runs };
  }

  private execute(config: ConfigRow, dedupeKey = this.dedupeKey(config)): ScheduleRunView {
    const now = this.now();
    const startedAt = now.toISOString();
    const leaseUntil = new Date(now.getTime() + Math.min(config.frequencySeconds * 1000, 60_000)).toISOString();
    let id: string = randomUUID();
    try {
      this.sqlite.prepare(
        `INSERT INTO schedule_runs (id, config_id, scope, ref_id, state, dedupe_key, started_at)
         VALUES (?, ?, ?, ?, 'running', ?, ?)`,
      ).run(id, config.id, config.scope, config.refId, dedupeKey, startedAt);
    } catch {
      // 同一窗口仍在等待 Worker 领取：复用运行记录继续确认，不重复建轮次。
      const existing = this.sqlite.prepare(`SELECT ${RUN_COLUMNS} FROM schedule_runs WHERE dedupe_key = ?`).get(dedupeKey) as RunRow | undefined;
      if (!existing) throw appError('CONFLICT', '同一调度窗口已在运行');
      if (existing.state !== 'running') return this.runView(existing);
      id = existing.id;
    }
    this.sqlite.prepare('UPDATE schedule_configs SET lease_until = ? WHERE id = ?').run(leaseUntil, config.id);
    try {
      const result = this.sync(config);
      // 已确认结果按调度轮次 + 事项版本/内容哈希持久化：
      // 事项在确认后被修改时，旧版确认不能再充当新版已交付的证据。
      let confirmed = this.confirmedDeliveries(id);
      const confirmedNow = (issueId: string, version: number, hash: string) =>
        (confirmed.get(issueId) ?? []).some((row) => row.version === version && row.contentHash === hash);
      const outstanding = result.snapshots.filter((snapshot) => !confirmedNow(snapshot.issueId, snapshot.version, snapshot.hash));
      let delivered = result.snapshots.filter((snapshot) => confirmedNow(snapshot.issueId, snapshot.version, snapshot.hash)).length;
      const skippedIds = new Set<string>();
      if (outstanding.length > 0) {
        const outstandingIds = outstanding.map((snapshot) => snapshot.issueId);
        const receipt = this.deliver?.(this.view(config), outstandingIds);
        if (!receipt || receipt.failed.length > 0) {
          throw appError('CONFLICT',
            `调度 Agent 未确认交付：失败 ${receipt?.failed.length ?? outstanding.length}/${outstanding.length}`
            + (receipt?.detail ? ` · ${receipt.detail}` : ''),
          );
        }
        for (const issueId of receipt.skipped ?? []) skippedIds.add(issueId);
        const actionableIds = outstandingIds.filter((issueId) => !skippedIds.has(issueId));
        const deliveredIds = new Set(receipt.delivered.filter((issueId) => outstandingIds.includes(issueId)));
        this.persistConfirmations(id, config.id, outstanding, deliveredIds, receipt.deliveredRuns ?? {});
        confirmed = this.confirmedDeliveries(id);
        delivered += deliveredIds.size;
        const pending = receipt.pending?.length ?? (actionableIds.length - deliveredIds.size);
        if (deliveredIds.size + pending !== actionableIds.length) {
          throw appError('CONFLICT', '调度 Agent 未确认全部交付结果');
        }
        if (pending > 0) {
          // 仍有事项等待 Worker 领取：保留 running 轮次，不落快照、不推进游标。
          this.sqlite.prepare(
            "UPDATE schedule_runs SET state = 'running', changed = ?, delivered = ?, cursor = ?, detail = ? WHERE id = ?",
          ).run(
            result.changed, delivered, config.cursor,
            `${result.detail}；已确认 ${delivered} 项，待 Worker 领取 ${pending} 项`,
            id,
          );
          this.sqlite.prepare('UPDATE schedule_configs SET lease_until = NULL WHERE id = ?').run(config.id);
          return this.runView(this.sqlite.prepare(`SELECT ${RUN_COLUMNS} FROM schedule_runs WHERE id = ?`).get(id) as RunRow);
        }
      }
      // 只落本轮真实确认过的版本；无资格跳过与确认后修改的事项都留给后续轮次。
      this.persistSnapshots(config, result.snapshots.filter((snapshot) =>
        confirmedNow(snapshot.issueId, snapshot.version, snapshot.hash) && !skippedIds.has(snapshot.issueId)));

      const finishedAt = this.iso();
      const detail = `${result.detail}；已交付 ${delivered} 项${skippedIds.size ? `，跳过 ${skippedIds.size} 项` : ''}`;
      this.sqlite.prepare(
        "UPDATE schedule_runs SET state = 'succeeded', changed = ?, delivered = ?, cursor = ?, finished_at = ?, detail = ? WHERE id = ?",
      ).run(result.changed, delivered, result.cursor, finishedAt, detail, id);
      this.sqlite.prepare(
        'UPDATE schedule_configs SET cursor = ?, next_run_at = ?, lease_until = NULL WHERE id = ?',
      ).run(result.cursor, new Date(this.now().getTime() + config.frequencySeconds * 1000).toISOString(), config.id);
    } catch (error) {
      this.sqlite.prepare(
        "UPDATE schedule_runs SET state = 'failed', finished_at = ?, detail = ?, dedupe_key = ? WHERE id = ?",
      ).run(this.iso(), error instanceof Error ? error.message : '同步失败', `${dedupeKey}:failed:${randomUUID()}`, id);
      this.sqlite.prepare('UPDATE schedule_configs SET lease_until = NULL WHERE id = ?').run(config.id);
      throw error;
    }
    return this.runView(this.sqlite.prepare(`SELECT ${RUN_COLUMNS} FROM schedule_runs WHERE id = ?`).get(id) as RunRow);
  }

  private runView(row: RunRow): ScheduleRunView {
    return {
      id: row.id, configId: row.configId, scope: row.scope, refId: row.refId,
      state: row.state, changed: row.changed, delivered: row.delivered, cursor: row.cursor, detail: row.detail,
      startedAt: row.startedAt, finishedAt: row.finishedAt,
    };
  }

  runs(limit = 50, allowed?: Set<string>): ScheduleRunView[] {
    const all = this.sqlite.prepare(`SELECT ${RUN_COLUMNS} FROM schedule_runs ORDER BY started_at DESC`).all() as RunRow[];
    const visible = allowed ? all.filter((row) => allowed.has(`${row.scope}:${row.refId}`)) : all;
    return visible.slice(0, Math.min(Math.max(limit, 1), 200)).map((row) => this.runView(row));
  }

  /** 读取当前固定快照，不写库、不推进游标。TAN-11077 提案生成与试运行共用此口径。 */
  snapshot(scope: ScheduleScope, refId: string): ScheduleSnapshot {
    const config = this.row(scope, refId);
    if (!config) throw appError('NOT_FOUND', '调度配置不存在');
    return this.collect(config);
  }

  /** 审批通过后落快照并推进增量游标；未审批/被拒绝的提案只留审计，不调用此方法。 */
  completeSnapshot(configId: string, snapshot: ScheduleSnapshot): void {
    const config = this.sqlite.prepare(`SELECT ${CONFIG_COLUMNS} FROM schedule_configs WHERE id = ?`).get(configId) as
      | ConfigRow
      | undefined;
    if (!config) throw appError('NOT_FOUND', '调度配置不存在');
    if (config.scope !== snapshot.scope || config.refId !== snapshot.refId) {
      throw appError('CONFLICT', '快照与调度配置不匹配');
    }
    // 审批可能改动事项（指派/状态/标签），因此落库的是「应用后」的真实指纹；
    // 否则下一次快照会把刚审批过的版本当成新变更，破坏固定快照幂等。
    const applied = snapshot.items.map((item) => {
      const row = this.sqlite.prepare('SELECT * FROM issues WHERE id = ?').get(item.issueId) as IssueLike | undefined;
      if (!row) return { issueId: item.issueId, hash: item.hash, version: item.version };
      const { version, hash } = issueContentVersion(this.sqlite, row);
      return { issueId: item.issueId, hash, version };
    });
    this.persistSnapshots(config, applied);
    const next = snapshot.nextCursor > config.cursor ? snapshot.nextCursor : config.cursor;
    this.sqlite.prepare(
      'UPDATE schedule_configs SET cursor = ?, next_run_at = ?, lease_until = NULL, updated_at = ? WHERE id = ?',
    ).run(
      next,
      new Date(this.now().getTime() + config.frequencySeconds * 1000).toISOString(),
      this.iso(),
      configId,
    );
  }

  /** 事项快照/增量同步：只比较真实字段，状态/标签/版本/依赖/最近变化任一改变才算变化。 */
  private sync(config: ConfigRow): {
    changed: number; changedIds: string[]; cursor: string; detail: string;
    snapshots: Array<{ issueId: string; hash: string; version: number }>;
  } {
    const snapshot = this.collect(config);
    return {
      changed: snapshot.items.length,
      changedIds: snapshot.items.map((item) => item.issueId),
      snapshots: snapshot.items.map((item) => ({ issueId: item.issueId, hash: item.hash, version: item.version })),
      cursor: snapshot.cursor,
      detail: `扫描 ${snapshot.scanned} 项，变化 ${snapshot.items.length} 项`,
    };
  }

  /** 唯一读取口径：范围条件 + 内容指纹，生成可复现的固定快照。 */
  private collect(config: ConfigRow): ScheduleSnapshot {
    const conditions = parseConditions(JSON.parse(config.conditions as unknown as string) as Record<string, unknown>);
    const params: string[] = [];
    let where = config.scope === 'team' ? 'team_id = ?' : 'project_id = ?';
    params.push(config.refId);
    if (conditions.states.length) {
      where += ` AND state IN (${conditions.states.map(() => '?').join(',')})`;
      params.push(...conditions.states);
    }
    if (conditions.priorities.length) {
      where += ` AND priority IN (${conditions.priorities.map(() => '?').join(',')})`;
      params.push(...conditions.priorities);
    }
    if (conditions.projectId) {
      where += ' AND project_id = ?';
      params.push(conditions.projectId);
    }
    if (conditions.query) {
      where += ' AND lower(title) LIKE ?';
      params.push(`%${conditions.query.toLowerCase()}%`);
    }
    if (conditions.labelIds.length) {
      where += ` AND EXISTS (SELECT 1 FROM issue_labels il WHERE il.issue_id = issues.id
        AND il.label_id IN (${conditions.labelIds.map(() => '?').join(',')}))`;
      params.push(...conditions.labelIds);
    }
    const rows = this.sqlite.prepare(
      `SELECT * FROM issues WHERE ${where} ORDER BY updated_at ASC, id ASC`,
    ).all(...params) as IssueLike[];
    const items: ScheduleSnapshotItem[] = [];
    let cursor = config.cursor;
    for (const issue of rows) {
      // 与 Worker 领取确认共用同一指纹算法，确保 run 归属的版本可追溯。
      const { version, hash } = issueContentVersion(this.sqlite, issue);
      const previous = this.sqlite.prepare(
        'SELECT content_hash FROM schedule_snapshots WHERE scope = ? AND ref_id = ? AND item_key = ?',
      ).get(config.scope, config.refId, issue.id) as { content_hash: string } | undefined;
      if (previous?.content_hash === hash) continue;
      items.push({ issueId: issue.id, identifier: issue.identifier, version, hash, updatedAt: issue.updated_at });
      if (issue.updated_at > cursor) cursor = issue.updated_at;
    }
    items.sort((a, b) => a.issueId.localeCompare(b.issueId));
    const key = createHash('sha256').update(JSON.stringify({
      configId: config.id,
      items: items.map((item) => ({ issueId: item.issueId, version: item.version, hash: item.hash })),
    })).digest('hex');
    return {
      key, configId: config.id, scope: config.scope, refId: config.refId, agentId: config.agentId,
      cursor, nextCursor: cursor, scanned: rows.length, items,
    };
  }

  private confirmedDeliveries(scheduleRunId: string): Map<string, Array<{ version: number; contentHash: string }>> {
    const rows = this.sqlite.prepare(
      'SELECT issue_id AS issueId, version, content_hash AS contentHash FROM schedule_delivery_confirmations WHERE schedule_run_id = ?',
    ).all(scheduleRunId) as Array<{ issueId: string; version: number; contentHash: string }>;
    const result = new Map<string, Array<{ version: number; contentHash: string }>>();
    for (const row of rows) {
      const list = result.get(row.issueId) ?? [];
      list.push({ version: row.version, contentHash: row.contentHash });
      result.set(row.issueId, list);
    }
    return result;
  }

  private persistConfirmations(
    scheduleRunId: string,
    configId: string,
    snapshots: Array<{ issueId: string; hash: string; version: number }>,
    deliveredIds: Set<string>,
    deliveredRuns: Record<string, string>,
  ): void {
    const statement = this.sqlite.prepare(
      `INSERT OR IGNORE INTO schedule_delivery_confirmations
         (id, schedule_run_id, config_id, issue_id, version, content_hash, worker_run_id, confirmed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const snapshot of snapshots) {
      if (!deliveredIds.has(snapshot.issueId)) continue;
      statement.run(
        randomUUID(), scheduleRunId, configId, snapshot.issueId, snapshot.version,
        snapshot.hash, deliveredRuns[snapshot.issueId] ?? null, this.iso(),
      );
    }
  }

  private persistSnapshots(config: ConfigRow, snapshots: Array<{ issueId: string; hash: string; version: number }>): void {
    const statement = this.sqlite.prepare(
      `INSERT INTO schedule_snapshots (scope, ref_id, item_key, content_hash, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(scope, ref_id, item_key) DO UPDATE SET content_hash = excluded.content_hash, updated_at = excluded.updated_at`,
    );
    for (const snapshot of snapshots) {
      statement.run(config.scope, config.refId, snapshot.issueId, snapshot.hash, this.iso());
    }
  }

  startLoop(intervalMs = 5_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      try { this.tick(); } catch { /* 单轮失败不停止循环，下一轮按 next_run_at 恢复 */ }
    }, intervalMs);
    this.timer.unref?.();
  }

  stopLoop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}

interface RunRow {
  id: string; configId: string; scope: ScheduleScope; refId: string;
  state: ScheduleRunView['state']; changed: number; delivered: number; cursor: string; detail: string | null;
  startedAt: string; finishedAt: string | null;
}

interface IssueLike {
  id: string; identifier: string; state: string; version: number; updated_at: string;
}

interface ParsedConditions {
  states: string[];
  priorities: string[];
  projectId: string | null;
  labelIds: string[];
  query: string | null;
  maxItems: number | null;
}

/** 归一化并校验条件；非法条件必须在配置阶段拒绝，不能静默变成「不过滤」。 */
function parseConditions(raw: Record<string, unknown>): ParsedConditions {
  const strings = (key: string): string[] => {
    const value = raw[key];
    if (value === undefined) return [];
    if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
      throw appError('VALIDATION_ERROR', `${key} 必须是字符串数组`);
    }
    return value as string[];
  };
  const rawProjectId = raw['projectId'];
  if (rawProjectId !== undefined && rawProjectId !== null && typeof rawProjectId !== 'string') {
    throw appError('VALIDATION_ERROR', 'projectId 必须是字符串');
  }
  const projectId = typeof rawProjectId === 'string' && rawProjectId.trim() ? rawProjectId.trim() : null;
  if (typeof rawProjectId === 'string' && !projectId) throw appError('VALIDATION_ERROR', 'projectId 不能为空');
  const labelIds = strings('labelIds');
  if (labelIds.length > 20) throw appError('VALIDATION_ERROR', 'labelIds 最多 20 个');
  const rawQuery = raw['query'];
  if (rawQuery !== undefined && rawQuery !== null && typeof rawQuery !== 'string') {
    throw appError('VALIDATION_ERROR', 'query 必须是字符串');
  }
  const query = typeof rawQuery === 'string' && rawQuery.trim() ? rawQuery.trim() : null;
  if (typeof rawQuery === 'string' && !query) throw appError('VALIDATION_ERROR', 'query 不能为空');
  const maxItems = raw['maxItems'];
  if (maxItems !== undefined && maxItems !== null &&
      (!Number.isInteger(maxItems) || (maxItems as number) < 1 || (maxItems as number) > 50)) {
    throw appError('VALIDATION_ERROR', 'maxItems 需在 1–50 之间');
  }
  return {
    states: strings('states'),
    priorities: strings('priorities'),
    projectId,
    labelIds,
    query,
    maxItems: maxItems === undefined ? null : maxItems as number,
  };
}
