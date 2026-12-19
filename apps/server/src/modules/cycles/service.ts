import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import type { DbHandle } from '../../db/client.ts';
import { activities, cycles, issues, teams } from '../../db/schema.ts';
import { resolveSettingsSource } from '../teams/hierarchy-resolver.ts';
import {
  CycleServiceError,
  type AddIssueInput,
  type CarryoverRule,
  type CycleActivityView,
  type CycleStatus,
  type CycleView,
  type CreateCycleInput,
  type RolloverInput,
  type RolloverResult,
  type CycleSchedulerStatus,
  type UpdateCycleInput,
} from './schemas.ts';

/** 已完成 / 取消的状态不参与结转（与团队工作流的 completed/canceled 类别对齐）。 */
const DONE_STATES = new Set(['done', 'completed', 'canceled', 'canceled']);

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

/**
 * 取某个 UTC 瞬间在指定 IANA 时区下的本地日历字段。
 * 用 Intl.DateTimeFormat（Node 内置 ICU），不引第三方日期库。
 */
function localParts(instant: Date, timezone: string): LocalParts {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = fmt.formatToParts(instant);
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour') % 24,
    minute: get('minute'),
  };
}

/**
 * 把「本地日历日 00:00」转换成 UTC 瞬间。
 * 用两次迭代补偿时区偏移（含夏令时切换）：先按猜测偏移算 UTC，再用结果反查实际偏移修正。
 */
function localMidnightToUtc(year: number, month: number, day: number, timezone: string): Date {
  const target = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  let utc = target;
  for (let i = 0; i < 3; i += 1) {
    const local = localParts(new Date(utc), timezone);
    const localAsUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, 0, 0);
    const offset = localAsUtc - utc;
    if (offset === 0) break;
    utc = target - offset;
  }
  return new Date(utc);
}

/** 在本地日历上加 N 天（跨月/跨年/夏令时均正确），返回本地 00:00 的 UTC 瞬间。 */
function addLocalDays(instant: Date, days: number, timezone: string): Date {
  const p = localParts(instant, timezone);
  const base = new Date(Date.UTC(p.year, p.month - 1, p.day, 12, 0, 0, 0));
  base.setUTCDate(base.getUTCDate() + days);
  return localMidnightToUtc(base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate(), timezone);
}

/** 自动结转默认轮询间隔；真实进程由 DAEX_CYCLE_LOOP_TICK_MS 覆盖。 */
export const DEFAULT_CYCLE_TICK_MS = 60_000;

export interface CycleServiceOptions {
  /** 可注入时钟，便于测试周期边界与 DST。 */
  now?: () => Date;
  /** 自动结转轮询间隔（毫秒）。 */
  tickMs?: number;
  /** 调度器生效时间（ISO）；早于此时刻不执行自动结转。 */
  effectiveAt?: string;
}

/** TAN-11022：团队周期的读写、边界计算与幂等结转。 */
export class CycleService {
  private readonly handle: DbHandle;
  private readonly now: () => Date;
  private readonly tickMs: number;
  private readonly effectiveAtMs: number | null;
  private tickTimer: ReturnType<typeof setInterval> | undefined;
  /** 进程级暂停：仅运维配置/内部入口可设置，不通过团队级 HTTP 管理接口暴露。 */
  private paused = false;
  /** 团队级暂停：HTTP pause/resume 只改这里，自动结转只跳过对应团队。 */
  private readonly pausedTeams = new Set<string>();

  constructor(handle: DbHandle, options: CycleServiceOptions = {}) {
    this.handle = handle;
    this.now = options.now ?? (() => new Date());
    this.tickMs = Math.max(1, options.tickMs ?? DEFAULT_CYCLE_TICK_MS);
    if (options.effectiveAt) {
      const parsed = Date.parse(options.effectiveAt);
      if (Number.isNaN(parsed)) {
        throw new CycleServiceError('VALIDATION_ERROR', '无效的调度生效时间', {
          effectiveAt: options.effectiveAt,
        });
      }
      this.effectiveAtMs = parsed;
    } else {
      this.effectiveAtMs = null;
    }
  }

  /** 有效时区校验：Intl 不接受时抛错。 */
  private assertTimezone(timezone: string): void {
    try {
      new Intl.DateTimeFormat('en-CA', { timeZone: timezone });
    } catch {
      throw new CycleServiceError('VALIDATION_ERROR', `无效时区：${timezone}`, { timezone });
    }
  }

  /**
   * 团队周期配置：时区 + 周期长度（天）。
   *
   * TAN-11005：开启周期继承的子团队读父团队的排期配置；周期**本身**（cycles 行）
   * 始终属于各自团队，继承的只是排期口径，避免两个团队共享同一个周期记录。
   */
  private teamConfig(teamId: string): { timezone: string; cycleLengthDays: number } {
    const source = resolveSettingsSource(this.handle.sqlite, teamId, 'cycles');
    const configTeamId = source?.inherited ? source.sourceTeamId : teamId;
    const row = this.handle.db
      .select({ timezone: teams.timezone, cycleLengthDays: teams.cycleLengthDays })
      .from(teams)
      .where(eq(teams.id, configTeamId))
      .get();
    if (!row) throw new CycleServiceError('NOT_FOUND', `团队不存在：${teamId}`);
    return row;
  }

  /** 供视图展示的派生状态。 */
  private statusOf(startsAt: string, endsAt: string, now: Date): CycleStatus {
    const t = now.getTime();
    if (t < Date.parse(startsAt)) return 'upcoming';
    if (t >= Date.parse(endsAt)) return 'completed';
    return 'active';
  }

  /**
   * 落库状态：completed 只由结转流程设置，create/update 不直接落 completed。
   * 否则「补建一个已结束的历史周期」会因为没有结转入口而永远无法处理未完成事项。
   */
  private persistedStatus(startsAt: string, endsAt: string, now: Date): CycleStatus {
    const derived = this.statusOf(startsAt, endsAt, now);
    return derived === 'completed' ? 'active' : derived;
  }

  private view(row: typeof cycles.$inferSelect, now: Date): CycleView {
    const stats = this.handle.sqlite
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN state IN ('done','completed','canceled') THEN 1 ELSE 0 END) AS done
           FROM issues WHERE cycle_id = ?`,
      )
      .get(row.id) as { total: number; done: number | null } | undefined;
    const total = stats?.total ?? 0;
    const done = stats?.done ?? 0;
    return {
      id: row.id,
      teamId: row.teamId,
      name: row.name,
      number: row.number,
      startsAt: row.startsAt,
      endsAt: row.endsAt,
      timezone: row.timezone,
      status: this.statusOf(row.startsAt, row.endsAt, now),
      enabled: Boolean(row.enabled),
      carryoverRule: row.carryoverRule as CarryoverRule,
      issueCount: total,
      completedCount: done,
      progress: total === 0 ? 0 : done / total,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      version: row.version,
    };
  }

  /** 列出团队周期；默认按开始时间正序。 */
  list(teamId: string, status?: CycleStatus): CycleView[] {
    const now = this.now();
    if (status) {
      // status 是派生值，这里按实际时间窗口过滤再校验派生状态。
      const rows = this.handle.db.select().from(cycles).where(eq(cycles.teamId, teamId)).all();
      return rows
        .map((row) => this.view(row, now))
        .filter((view) => view.status === status)
        .sort((a, b) => a.startsAt.localeCompare(b.startsAt));
    }
    const rows = this.handle.db
      .select()
      .from(cycles)
      .where(eq(cycles.teamId, teamId))
      .orderBy(cycles.startsAt)
      .all();
    return rows.map((row) => this.view(row, now));
  }

  get(id: string): CycleView {
    const row = this.handle.db.select().from(cycles).where(eq(cycles.id, id)).get();
    if (!row) throw new CycleServiceError('NOT_FOUND', `周期不存在：${id}`);
    return this.view(row, this.now());
  }

  /** 团队周期变更历史。 */
  history(cycleId: string, limit = 100): CycleActivityView[] {
    const rows = this.handle.sqlite
      .prepare(
        `SELECT id, kind, actor_id AS actorId, metadata, created_at AS createdAt
           FROM activities
          WHERE issue_id IS NULL AND json_extract(metadata, '$.cycleId') = ?
          ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(cycleId, limit) as Array<{
      id: string;
      kind: string;
      actorId: string;
      metadata: string;
      createdAt: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      actorId: row.actorId,
      reason: (JSON.parse(row.metadata) as { reason?: string }).reason ?? null,
      createdAt: String(row.createdAt),
    }));
  }

  private record(
    actor: { type: string; id: string },
    kind: string,
    cycleId: string,
    details: Record<string, unknown>,
  ): void {
    this.handle.db
      .insert(activities)
      .values({
        id: randomUUID(),
        kind,
        actorType: actor.type,
        actorId: actor.id,
        issueId: null,
        changes: JSON.stringify([]),
        metadata: JSON.stringify({ cycleId, ...details }),
      })
      .run();
  }

  /**
   * 创建周期。未给起止时间时：以 now 所在本地日期为起点，按团队时区/长度生成边界。
   * 显式给 startsAt 时按团队本地日 00:00 对齐，endsAt = startsAt + length（本地日历天）。
   */
  create(
    input: CreateCycleInput,
    actor: { type: 'user' | 'agent'; id: string } = { type: 'user', id: 'local-user' },
  ): CycleView {
    const config = this.teamConfig(input.teamId);
    const timezone = input.timezone ?? config.timezone;
    this.assertTimezone(timezone);
    const length = input.cycleLengthDays ?? config.cycleLengthDays;

    const now = this.now();
    let startsAt: Date;
    if (input.startsAt) {
      const p = localParts(new Date(input.startsAt), timezone);
      startsAt = localMidnightToUtc(p.year, p.month, p.day, timezone);
    } else {
      const p = localParts(now, timezone);
      startsAt = localMidnightToUtc(p.year, p.month, p.day, timezone);
    }
    const endsAt = input.endsAt ? new Date(input.endsAt) : addLocalDays(startsAt, length, timezone);
    if (endsAt.getTime() <= startsAt.getTime()) {
      throw new CycleServiceError('VALIDATION_ERROR', '周期结束时间必须晚于开始时间');
    }

    return this.handle.db.transaction((tx) => {
      const last = tx
        .select({ number: cycles.number })
        .from(cycles)
        .where(eq(cycles.teamId, input.teamId))
        .orderBy(sql`${cycles.number} desc`)
        .get();
      const number = (last?.number ?? 0) + 1;
      const id = randomUUID();
      const name = input.name?.trim() || `Cycle ${number}`;
      try {
        tx.insert(cycles)
          .values({
            id,
            teamId: input.teamId,
            name,
            number,
            startsAt: startsAt.toISOString(),
            endsAt: endsAt.toISOString(),
            timezone,
            status: this.persistedStatus(startsAt.toISOString(), endsAt.toISOString(), now),
            enabled: input.enabled === false ? 0 : 1,
            carryoverRule: input.carryoverRule ?? 'rollover',
          })
          .run();
      } catch (error) {
        if ((error as { code?: string }).code?.startsWith('SQLITE_CONSTRAINT')) {
          throw new CycleServiceError('CONFLICT', '周期编号冲突，请重试', { teamId: input.teamId, number });
        }
        throw error;
      }
      this.record(actor, 'cycle.created', id, { name, number, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString() });
      const row = tx.select().from(cycles).where(eq(cycles.id, id)).get()!;
      return this.view(row, now);
    });
  }

  update(
    id: string,
    input: UpdateCycleInput,
    actor: { type: 'user' | 'agent'; id: string } = { type: 'user', id: 'local-user' },
  ): CycleView {
    return this.handle.db.transaction((tx) => {
      const current = tx.select().from(cycles).where(eq(cycles.id, id)).get();
      if (!current) throw new CycleServiceError('NOT_FOUND', `周期不存在：${id}`);
      if (current.version !== input.version) {
        throw new CycleServiceError('CONFLICT', '版本冲突，请基于最新版本重试', {
          expectedVersion: current.version,
          providedVersion: input.version,
        });
      }
      if (input.timezone) this.assertTimezone(input.timezone);
      const patch: Record<string, unknown> = {};
      if (input.name !== undefined) patch['name'] = input.name.trim();
      if (input.startsAt !== undefined) patch['startsAt'] = input.startsAt;
      if (input.endsAt !== undefined) patch['endsAt'] = input.endsAt;
      if (input.timezone !== undefined) patch['timezone'] = input.timezone;
      if (input.enabled !== undefined) patch['enabled'] = input.enabled ? 1 : 0;
      if (input.carryoverRule !== undefined) patch['carryoverRule'] = input.carryoverRule;
      const startsAt = (patch['startsAt'] as string | undefined) ?? current.startsAt;
      const endsAt = (patch['endsAt'] as string | undefined) ?? current.endsAt;
      if (Date.parse(endsAt) <= Date.parse(startsAt)) {
        throw new CycleServiceError('VALIDATION_ERROR', '周期结束时间必须晚于开始时间');
      }
      patch['status'] = this.persistedStatus(startsAt, endsAt, this.now());
      if (Object.keys(patch).length > 0) {
        tx.update(cycles)
          .set({ ...patch, version: current.version + 1, updatedAt: new Date().toISOString() })
          .where(and(eq(cycles.id, id), eq(cycles.version, input.version)))
          .run();
      }
      this.record(actor, 'cycle.updated', id, { changes: Object.keys(patch) });
      const row = tx.select().from(cycles).where(eq(cycles.id, id)).get()!;
      return this.view(row, this.now());
    });
  }

  /** 加入/移除事项：校验事项与周期同团队；写 issues.cycle_id 与活动历史。 */
  setIssue(
    cycleId: string,
    input: AddIssueInput,
    actor: { type: 'user' | 'agent'; id: string } = { type: 'user', id: 'local-user' },
  ): { issueId: string; cycleId: string | null } {
    return this.handle.db.transaction((tx) => {
      const cycle = tx.select().from(cycles).where(eq(cycles.id, cycleId)).get();
      if (!cycle) throw new CycleServiceError('NOT_FOUND', `周期不存在：${cycleId}`);
      const issue = tx.select({ id: issues.id, teamId: issues.teamId, cycleId: issues.cycleId })
        .from(issues)
        .where(eq(issues.id, input.issueId))
        .get();
      if (!issue) throw new CycleServiceError('NOT_FOUND', `事项不存在：${input.issueId}`);
      if (issue.teamId !== cycle.teamId) {
        throw new CycleServiceError('VALIDATION_ERROR', '事项与周期不属于同一团队', {
          issueTeamId: issue.teamId,
          cycleTeamId: cycle.teamId,
        });
      }
      const next = input.cycleId === null ? null : cycleId;
      // input.cycleId 为 null=移除；为周期 id 时确认与路径一致。
      if (input.cycleId !== null && input.cycleId !== cycleId) {
        throw new CycleServiceError('VALIDATION_ERROR', 'cycleId 与路径不一致');
      }
      // 移除必须基于事项「当前」归属：从 A 移到 B 后，用 A 页面上的旧数据再点移除，
      // 不能清掉 B 的归属。归属已变更为「另一个周期」时返回 409 让客户端刷新；
      // 归属已为 null（重复移除）保持幂等，不误报冲突。
      if (input.cycleId === null && issue.cycleId !== null && issue.cycleId !== cycleId) {
        throw new CycleServiceError('CONFLICT', '事项已不属于该周期，请刷新后重试', {
          expectedCycleId: cycleId,
          actualCycleId: issue.cycleId,
        });
      }
      if (issue.cycleId !== next) {
        tx.update(issues)
          .set({ cycleId: next, updatedAt: new Date().toISOString(), version: sql`${issues.version} + 1` })
          .where(eq(issues.id, input.issueId))
          .run();
        this.record(actor, next ? 'cycle.issue_added' : 'cycle.issue_removed', cycleId, {
          issueId: input.issueId,
          from: issue.cycleId,
          to: next,
          reason: input.reason ?? null,
        });
      }
      return { issueId: input.issueId, cycleId: next };
    });
  }

  // ------------------------------------------------------------ 自动结转调度器（TAN-11022 返修）

  /** 调度器进程级状态：供自检与测试断言，不改变结转数据。 */
  get schedulerStatus(): CycleSchedulerStatus {
    return {
      running: Boolean(this.tickTimer),
      paused: this.paused,
      processPaused: this.paused,
      teamPaused: false,
      tickMs: this.tickMs,
      effectiveAt: this.effectiveAtMs === null ? null : new Date(this.effectiveAtMs).toISOString(),
    };
  }

  /** 指定团队的有效状态：团队级暂停与进程级暂停都对外表现为 paused。 */
  statusForTeam(teamId: string): CycleSchedulerStatus {
    const teamPaused = this.pausedTeams.has(teamId);
    return {
      ...this.schedulerStatus,
      paused: this.paused || teamPaused,
      teamPaused,
    };
  }

  /** 进程级暂停：仅由运维配置（DAEX_CYCLE_LOOP_PAUSED）与内部测试入口使用。 */
  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  isPaused(): boolean {
    return this.paused;
  }

  /**
   * 团队级暂停/恢复：只影响该团队的自动结转；手动 HTTP 结转不受影响。
   * HTTP 管理接口必须先对该 teamId 完成授权，再调用这里。
   */
  setTeamPaused(teamId: string, paused: boolean): void {
    if (!teamId.trim()) return;
    if (paused) this.pausedTeams.add(teamId);
    else this.pausedTeams.delete(teamId);
  }

  isTeamPaused(teamId: string): boolean {
    return this.pausedTeams.has(teamId);
  }

  /**
   * 单轮自动结转：只走内部入口，使用服务端时钟，不接受客户端参数。
   * 受暂停与生效时间约束；重复调用幂等（已完成的周期不会被再次处理）。
   * 直接调用此方法即可验证调度行为，无需手工 HTTP 触发。
   */
  scheduledTick(
    actor: { type: 'user' | 'agent'; id: string } = { type: 'agent', id: 'cycle-scheduler' },
  ): RolloverResult {
    const empty: RolloverResult = { processed: 0, created: [], moved: 0, completed: 0 };
    if (this.paused) return empty;
    const now = this.now();
    if (this.effectiveAtMs !== null && now.getTime() < this.effectiveAtMs) return empty;
    return this.rolloverInternal(
      { now: now.toISOString(), skipTeamIds: [...this.pausedTeams] },
      actor,
    );
  }

  /** 启动真实定时器循环；重复调用幂等。 */
  startLoop(): void {
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => {
      try {
        this.scheduledTick();
      } catch {
        // 单轮失败不影响下一轮，避免调度器因一次异常永久停摆。
      }
    }, this.tickMs);
    this.tickTimer.unref?.();
  }

  /** 关闭时停止调度；重复调用幂等。 */
  stopLoop(): void {
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = undefined;
  }

  /**
   * HTTP 手动结转入口（TAN-11022）：强制单团队、使用服务端时钟，不接受客户端传入的 now。
   * 授权由路由层按目标团队完成；这里只做服务层保护，确保即使绕过路由也不会全局扫描。
   */
  rolloverForTeam(
    teamId: string,
    actor: { type: 'user' | 'agent'; id: string } = { type: 'user', id: 'local-user' },
  ): RolloverResult {
    return this.rolloverInternal({ teamId }, actor);
  }

  /**
   * 内部结转入口（cron / 测试）：可注入 now、可全局扫描所有团队。
   * 不对外暴露为 HTTP 路由；测试通过构造注入的 now 验证边界。
   *
   * 对到期（endsAt <= now）且启用的周期，按 carryover_rule 处理未完成事项：
   * - rollover：创建/复用team的下一周期，把未完成事项移入；
   * - none：不动事项，只把周期标记完成。
   * 幂等：以 (issue_id, from_cycle, to_cycle) 去重；已迁移的事项 cycle_id 已变更，不会重复。
   */
  rolloverInternal(
    input: RolloverInput = {},
    actor: { type: 'user' | 'agent'; id: string } = { type: 'agent', id: 'rollover' },
  ): RolloverResult {
    const now = input.now ? new Date(input.now) : this.now();
    const result: RolloverResult = { processed: 0, created: [], moved: 0, completed: 0 };

    const dueRows = this.handle.db.select().from(cycles).all().filter((row) => {
      if (!row.enabled) return false;
      if (input.teamId && row.teamId !== input.teamId) return false;
      // 团队级暂停只拦自动调度；显式 teamId 的手工结转不做此过滤。
      if (!input.teamId && input.skipTeamIds?.includes(row.teamId)) return false;
      return Date.parse(row.endsAt) <= now.getTime() && row.status !== 'completed';
    });

    for (const cycle of dueRows) {
      this.handle.db.transaction((tx) => {
        // 重新读取并加状态条件，避免并发重复处理。
        const fresh = tx.select().from(cycles).where(eq(cycles.id, cycle.id)).get();
        if (!fresh || !fresh.enabled || fresh.status === 'completed') return;

        const unfinished = tx
          .select({ id: issues.id, state: issues.state })
          .from(issues)
          .where(eq(issues.cycleId, cycle.id))
          .all()
          .filter((issue) => !DONE_STATES.has(issue.state));

        let targetId: string | null = null;
        if (unfinished.length > 0 && cycle.carryoverRule === 'rollover') {
          // 查找同团队是否已存在紧邻的下一周期（按本地日历对齐 endsAt），没有则创建。
          const existing = tx
            .select()
            .from(cycles)
            .where(eq(cycles.teamId, cycle.teamId))
            .all()
            .find((candidate) => candidate.startsAt === cycle.endsAt);
          if (existing) {
            targetId = existing.id;
          } else {
            const config = this.teamConfig(cycle.teamId);
            const timezone = cycle.timezone || config.timezone;
            const start = new Date(cycle.endsAt);
            const p = localParts(start, timezone);
            const alignedStart = localMidnightToUtc(p.year, p.month, p.day, timezone);
            const length = Math.max(
              1,
              Math.round((Date.parse(cycle.endsAt) - Date.parse(cycle.startsAt)) / 86_400_000),
            );
            const alignedEnd = addLocalDays(alignedStart, length, timezone);
            const lastNumber = tx
              .select({ number: cycles.number })
              .from(cycles)
              .where(eq(cycles.teamId, cycle.teamId))
              .orderBy(sql`${cycles.number} desc`)
              .get()?.number ?? 0;
            targetId = randomUUID();
            tx.insert(cycles)
              .values({
                id: targetId,
                teamId: cycle.teamId,
                name: `Cycle ${lastNumber + 1}`,
                number: lastNumber + 1,
                startsAt: alignedStart.toISOString(),
                endsAt: alignedEnd.toISOString(),
                timezone,
                status: this.statusOf(alignedStart.toISOString(), alignedEnd.toISOString(), now),
                enabled: 1,
                carryoverRule: cycle.carryoverRule,
              })
              .run();
            result.created.push(targetId);
            this.record(actor, 'cycle.created', targetId, {
              via: 'rollover',
              fromCycle: cycle.id,
              startsAt: alignedStart.toISOString(),
              endsAt: alignedEnd.toISOString(),
            });
          }
        }

        if (targetId) {
          for (const issue of unfinished) {
            // 幂等：cycle_id 已是目标则跳过。
            const currentIssue = tx.select({ cycleId: issues.cycleId }).from(issues).where(eq(issues.id, issue.id)).get();
            if (!currentIssue || currentIssue.cycleId === targetId) continue;
            tx.update(issues)
              .set({ cycleId: targetId, updatedAt: new Date().toISOString(), version: sql`${issues.version} + 1` })
              .where(eq(issues.id, issue.id))
              .run();
            result.moved += 1;
            this.record(actor, 'cycle.issue_rolled_over', targetId, {
              issueId: issue.id,
              fromCycle: cycle.id,
              toCycle: targetId,
            });
          }
        }
        tx.update(cycles)
          .set({ status: 'completed', updatedAt: new Date().toISOString(), version: sql`${cycles.version} + 1` })
          .where(eq(cycles.id, cycle.id))
          .run();
        this.record(actor, 'cycle.completed', cycle.id, {
          moved: targetId ? unfinished.length : 0,
          rule: cycle.carryoverRule,
        });
        result.processed += 1;
        result.completed += unfinished.filter((i) => DONE_STATES.has(i.state)).length;
      });
    }
    return result;
  }
}
