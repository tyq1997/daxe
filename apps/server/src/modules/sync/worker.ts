/**
 * TAN-11178：桌面后台自动同步工作器。
 *
 * 设计原则（与验收要求一致）：
 * - 桌面内置服务启动后自动运行，浏览器不打开也在同步；云端自身进程不启用。
 * - 团队、项目、里程碑、事项、评论按依赖顺序自动全量上云；映射写入 `sync_id_map`，
 *   重复启动/重复批次都是幂等的。
 * - 本地 `recordChange` 提交后防抖触发 push；同时定时 pull 手机端变更。
 * - pull 回写走 `withSyncEventSuppression`，不会生成新的本地事件再回推；
 *   自己 push 出去又被 pull 回来的事件按 `clientId` 跳过。
 * - 网络/5xx 指数退避；401 由 CloudTokenManager 自动刷新并重放；
 *   冲突写入 `sync_worker_conflicts`，留给 Web 状态面板裁决。
 *
 * 这里不记录任何 token：所有云端请求都经 `CloudTokenManager.requestWithAuth`。
 */
import { randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import type { CloudTokenManager } from '../auth/cloud-session.ts';
import { CloudSessionError } from '../auth/cloud-session.ts';
import { allocateIssueIdentifier, observeIssueIdentifier } from '../issues/identifier.ts';
import { exportLocalSync } from './import.ts';
import {
  COMMENT_FIELD_COLUMNS,
  ISSUE_FIELD_COLUMNS,
  MILESTONE_FIELD_COLUMNS,
  PROJECT_FIELD_COLUMNS,
  normalizeCommentFields,
  normalizeIssueFields,
  normalizeMilestoneFields,
  normalizeProjectFields,
} from './fields.ts';
import {
  findIdMap,
  findIdMapByCloud,
  isSyncIdEntityType,
  upsertIdMap,
  type SyncIdEntityType,
} from './id-map.ts';
import { appendSyncEvent, subscribeSyncActivity, withSyncEventSuppression } from './events.ts';
import { recordTombstone } from './tombstones.ts';

type Sqlite = DbHandle['sqlite'];
type SyncEntityType = 'issue' | 'comment' | 'project' | 'milestone';

const SYNC_ENTITY_TYPES: readonly SyncEntityType[] = ['issue', 'comment', 'project', 'milestone'];
const IMPORT_ORDER: SyncIdEntityType[] = ['team', 'project', 'milestone', 'issue', 'comment'];

function isSyncEntityType(value: string): value is SyncEntityType {
  return (SYNC_ENTITY_TYPES as readonly string[]).includes(value);
}

function text(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function json(value: unknown): string {
  try {
    return JSON.stringify(value ?? null);
  } catch {
    return 'null';
  }
}

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

export type AutoSyncState =
  'disabled' | 'idle' | 'syncing' | 'offline' | 'error' | 'conflict' | 'reauth';

export interface AutoSyncTeamStatus {
  localTeamId: string;
  cloudTeamId: string;
  name: string;
  key: string;
  pullCursor: number;
}

export interface AutoSyncStatusView {
  enabled: boolean;
  running: boolean;
  state: AutoSyncState;
  synced: number;
  pending: number;
  pulled: number;
  conflicts: number;
  lastSyncAt: string | null;
  lastPullAt: string | null;
  lastPushAt: string | null;
  lastError: string | null;
  reauthRequired: boolean;
  retryCount: number;
  nextRetryAt: string | null;
  cursor: number;
  clientId: string;
  teams: AutoSyncTeamStatus[];
}

export interface AutoSyncConflictView {
  id: string;
  teamId: string;
  entityType: string;
  entityId: string;
  cloudEntityId: string | null;
  field: string;
  localValue: unknown;
  remoteValue: unknown;
  remoteVersion: number;
  localSeq: number | null;
  remoteSeq: number | null;
  status: 'open' | 'local' | 'cloud' | 'dismissed';
  reason: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface AutoSyncWorkerOptions {
  db: () => DbHandle;
  /** 云端会话刷新器；没有 TAN-11176 会话时工作器为 disabled。 */
  session?: CloudTokenManager;
  enabled?: boolean;
  pollMs?: number;
  debounceMs?: number;
  batchSize?: number;
  retryBaseMs?: number;
  now?: () => number;
  clientId?: string;
  /** 只接收脱敏事件与状态字段，绝不传 token。 */
  logger?: (event: string, fields?: Record<string, string | number | boolean | null>) => void;
}

interface CloudTeam {
  id: string;
  name: string;
  key: string;
}

interface ChangeRow {
  seq: number;
  team_id: string | null;
  entity_type: string;
  entity_id: string;
  op: string;
  fields_json: string;
  version: number;
  client_id: string;
  device_id: string;
  client_at: string;
}

interface PulledChange {
  seq: number;
  entityType: string;
  entityId: string;
  op: string;
  fields: Record<string, unknown>;
  version: number;
  clientAt?: string;
  deviceId?: string;
  clientId?: string;
  teamId?: string | null;
}

interface ImportItem {
  entityType: string;
  localId: string;
  localVersion: number;
  fields: Record<string, unknown>;
}

interface ImportResult {
  entityType: string;
  localId: string;
  action: string;
  cloudId?: string;
  identifier?: string;
  version?: number;
  error?: string;
}

interface ConflictRow {
  id: string;
  team_id: string;
  entity_type: string;
  entity_id: string;
  cloud_entity_id: string | null;
  field: string;
  local_value_json: string | null;
  remote_value_json: string | null;
  remote_version: number;
  local_seq: number | null;
  remote_seq: number | null;
  status: 'open' | 'local' | 'cloud' | 'dismissed';
  reason: string | null;
  payload_json: string | null;
  created_at: string;
  resolved_at: string | null;
}

class CloudHttpError extends Error {
  readonly status: number;
  readonly path?: string;
  readonly code?: string;
  readonly serverMessage?: string;
  constructor(
    status: number,
    message: string,
    options?: { path?: string; code?: string; serverMessage?: string },
  ) {
    super(message);
    this.name = 'CloudHttpError';
    this.status = status;
    this.path = options?.path;
    this.code = options?.code;
    this.serverMessage = options?.serverMessage;
  }
}

export class AutoSyncWorker {
  private readonly db: () => DbHandle;
  private readonly session?: CloudTokenManager;
  private readonly enabled: boolean;
  private readonly pollMs: number;
  private readonly debounceMs: number;
  private readonly batchSize: number;
  private readonly retryBaseMs: number;
  private readonly now: () => number;
  private readonly configuredClientId?: string;
  private readonly logger?: AutoSyncWorkerOptions['logger'];

  private started = false;
  private running = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private unsubscribe: (() => void) | undefined;
  private unsubscribeSession: (() => void) | undefined;
  private initialized = false;
  private clientId = '';
  private deviceId = '';
  private lastLocalSeq = 0;
  private synced = 0;
  private pulled = 0;
  private retryCount = 0;
  private nextRetryAt = 0;
  private lastSyncAt: string | null = null;
  private lastPullAt: string | null = null;
  private lastPushAt: string | null = null;
  private lastError: string | null = null;
  private reauthRequired = false;
  private state: AutoSyncState = 'idle';
  private fullImportDone = false;
  private cloudTeams: CloudTeam[] = [];
  private cloudTeamsAt = 0;
  private mappedTeams: AutoSyncTeamStatus[] = [];
  private mutableTeams: Array<{
    localTeamId: string;
    cloudTeamId: string;
    name: string;
    key: string;
  }> = [];

  constructor(options: AutoSyncWorkerOptions) {
    this.db = options.db;
    this.session = options.session;
    this.enabled = (options.enabled ?? true) && Boolean(options.session);
    this.pollMs = Math.max(20, options.pollMs ?? 5_000);
    this.debounceMs = Math.max(10, options.debounceMs ?? 1_200);
    this.batchSize = Math.min(500, Math.max(20, options.batchSize ?? 150));
    this.retryBaseMs = Math.max(20, options.retryBaseMs ?? 1_000);
    this.now = options.now ?? (() => Date.now());
    this.configuredClientId = options.clientId;
    this.logger = options.logger;
    if (!this.enabled) this.state = 'disabled';
  }

  /** 注册 onReady 时调用；重复调用安全。 */
  start(): void {
    if (!this.enabled || this.started) return;
    this.started = true;
    this.unsubscribe = subscribeSyncActivity(() => this.schedule());
    this.unsubscribeSession = this.session?.subscribe?.((event) => {
      if (event === 'saved') this.onCloudSessionSaved();
      else this.onCloudSessionCleared();
    });
    this.timer = setInterval(() => this.schedule(), this.pollMs);
    this.timer.unref?.();
    // 启动即跑一轮（不等防抖），保证存量数据在服务起来后马上上云。
    void this.tick();
  }

  stop(): void {
    this.started = false;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.unsubscribeSession?.();
    this.unsubscribeSession = undefined;
    if (this.timer) clearInterval(this.timer);
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.timer = undefined;
    this.debounceTimer = undefined;
  }

  /** 用户重新登录官网并保存云端 JWT 后立即解除 reauth 锁死并启动同步。 */
  private onCloudSessionSaved(): void {
    if (!this.enabled || !this.started) return;
    this.reauthRequired = false;
    this.retryCount = 0;
    this.nextRetryAt = 0;
    this.lastError = null;
    this.cloudTeams = [];
    this.cloudTeamsAt = 0;
    this.state = 'idle';
    this.logger?.('auto-sync.session-restored');
    void this.tick();
  }

  /** 用户显式退出登录后暂停后台推送，等待下次登录再重新对齐团队与存量。 */
  private onCloudSessionCleared(): void {
    this.reauthRequired = true;
    this.state = 'reauth';
    this.lastError = '云端登录已失效，请重新登录';
    this.cloudTeams = [];
    this.cloudTeamsAt = 0;
    this.mappedTeams = [];
    this.mutableTeams = [];
    this.fullImportDone = false;
    this.logger?.('auto-sync.session-cleared');
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /** 防抖唤醒；只安排一次 tick，事务提交后自然能看到已写入的事件。 */
  schedule(): void {
    if (!this.enabled || this.running || !this.started) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      void this.tick();
    }, this.debounceMs);
    this.debounceTimer.unref?.();
  }

  /** 手动「立即同步」：清掉退避并等待一轮完成；若云端会话已恢复则自动解除 reauth 阻塞。 */
  async syncNow(): Promise<AutoSyncStatusView> {
    if (!this.enabled) return this.status();
    if (this.reauthRequired) {
      const sessionStatus = await this.session?.status().catch(() => null);
      if (sessionStatus?.active && !sessionStatus.reauthRequired) {
        this.reauthRequired = false;
        this.lastError = null;
        this.state = 'idle';
      }
    }
    this.nextRetryAt = 0;
    await this.tick();
    return this.status();
  }

  /** 手动「失败重试」：重置退避并重新探测云端会话，未解决冲突仍需在面板裁决。 */
  retryNow(): AutoSyncStatusView {
    this.reauthRequired = false;
    this.retryCount = 0;
    this.nextRetryAt = 0;
    this.lastError = null;
    if (this.enabled) this.state = 'idle';
    this.schedule();
    return this.status();
  }

  /** 状态查询；即使工作器未启用也返回可渲染结构。 */
  status(): AutoSyncStatusView {
    if (!this.enabled) {
      return {
        enabled: false,
        running: false,
        state: 'disabled',
        synced: 0,
        pending: 0,
        pulled: 0,
        conflicts: 0,
        lastSyncAt: null,
        lastPullAt: null,
        lastPushAt: null,
        lastError: null,
        reauthRequired: false,
        retryCount: 0,
        nextRetryAt: null,
        cursor: 0,
        clientId: '',
        teams: [],
      };
    }
    const handle = this.db();
    this.ensureInitialized(handle);
    const open = this.openConflictCount(handle.sqlite);
    const pending = this.pendingCount(handle.sqlite);
    return {
      enabled: true,
      running: this.running,
      state: this.running
        ? 'syncing'
        : this.reauthRequired
          ? 'reauth'
          : open > 0
            ? 'conflict'
            : this.state,
      synced: this.synced,
      pending,
      pulled: this.pulled,
      conflicts: open,
      lastSyncAt: this.lastSyncAt,
      lastPullAt: this.lastPullAt,
      lastPushAt: this.lastPushAt,
      lastError: this.lastError,
      reauthRequired: this.reauthRequired,
      retryCount: this.retryCount,
      nextRetryAt: this.nextRetryAt > 0 ? new Date(this.nextRetryAt).toISOString() : null,
      cursor: this.lastLocalSeq,
      clientId: this.clientId,
      teams: this.mappedTeams,
    };
  }

  listConflicts(
    status: 'open' | 'local' | 'cloud' | 'dismissed' | 'all' = 'open',
  ): AutoSyncConflictView[] {
    const handle = this.db();
    const rows = (
      status === 'all'
        ? handle.sqlite
            .prepare('SELECT * FROM sync_worker_conflicts ORDER BY created_at DESC LIMIT 200')
            .all()
        : handle.sqlite
            .prepare(
              'SELECT * FROM sync_worker_conflicts WHERE status = ? ORDER BY created_at DESC LIMIT 200',
            )
            .all(status)
    ) as ConflictRow[];
    return rows.map((row) => ({
      id: row.id,
      teamId: row.team_id,
      entityType: row.entity_type,
      entityId: row.entity_id,
      cloudEntityId: row.cloud_entity_id,
      field: row.field,
      localValue: this.parseJson(row.local_value_json),
      remoteValue: this.parseJson(row.remote_value_json),
      remoteVersion: Number(row.remote_version),
      localSeq: row.local_seq === null ? null : Number(row.local_seq),
      remoteSeq: row.remote_seq === null ? null : Number(row.remote_seq),
      status: row.status,
      reason: row.reason,
      createdAt: row.created_at,
      resolvedAt: row.resolved_at,
    }));
  }

  /**
   * 冲突裁决。
   * - local：把本地值重新入队（带当前 clientAt，确保云端 LWW 接受）；导入冲突重放一次 apply。
   * - cloud：把云端值写回本地（抑制事件，不回环），或对导入冲突选择关联云端实体。
   */
  async resolveConflict(
    id: string,
    choice: 'local' | 'cloud',
  ): Promise<{ ok: boolean; conflict?: AutoSyncConflictView; error?: string }> {
    const handle = this.db();
    const row = handle.sqlite
      .prepare('SELECT * FROM sync_worker_conflicts WHERE id = ?')
      .get(id) as ConflictRow | undefined;
    if (!row) return { ok: false, error: '冲突不存在' };
    if (row.status !== 'open') return { ok: false, error: '冲突已处理' };
    const payload = this.parseJson(row.payload_json) as ImportItem | null;
    try {
      if (payload && row.field === '*') {
        const team = this.mutableTeams.find((item) => item.localTeamId === row.team_id);
        if (!team) return { ok: false, error: '团队映射不存在' };
        const result = await this.applyImport(team, [payload], { [payload.localId]: choice });
        const applied = result.results.find((item) => item.localId === payload.localId);
        if (applied && applied.action !== 'error' && applied.action !== 'conflict') {
          if (applied.cloudId) {
            this.persistMapping(
              row.team_id,
              payload.entityType,
              payload.localId,
              applied.cloudId,
              payload.localVersion,
            );
          }
        } else if (choice === 'local' && applied?.action === 'conflict') {
          return { ok: false, error: applied.error ?? '仍无法保留本地' };
        }
      } else if (choice === 'local') {
        this.requeueLocal(handle.sqlite, row);
      } else {
        // 采用云端：先撤掉同字段的本地待推送变更，再回写远端值，避免下一轮本地又覆盖云端。
        this.dropPendingField(handle.sqlite, row);
        this.applyConflictRemote(handle.sqlite, row);
      }
      handle.sqlite
        .prepare('UPDATE sync_worker_conflicts SET status = ?, resolved_at = ? WHERE id = ?')
        .run(choice, new Date(this.now()).toISOString(), id);
      const updated = this.listConflicts('all').find((item) => item.id === id);
      this.schedule();
      return { ok: true, ...(updated ? { conflict: updated } : {}) };
    } catch (error) {
      return { ok: false, error: this.safeError(error) };
    }
  }

  /* ------------------------------------------------------------------ *
   * tick / 同步主循环
   * ------------------------------------------------------------------ */

  private async tick(): Promise<void> {
    if (!this.enabled || this.running) return;
    if (this.reauthRequired) return;
    if (this.nextRetryAt > this.now()) {
      this.schedule();
      return;
    }
    this.running = true;
    this.state = 'syncing';
    try {
      const handle = this.db();
      this.ensureInitialized(handle);
      await this.alignTeams(handle);
      if (!this.fullImportDone) {
        await this.runFullImport(handle);
        this.fullImportDone = true;
        this.logger?.('auto-sync.full-import-done', {
          teams: this.mappedTeams.length,
          synced: this.synced,
        });
      }
      await this.pullAll(handle);
      await this.pushPending(handle);
      this.retryCount = 0;
      this.nextRetryAt = 0;
      this.lastError = null;
      this.lastSyncAt = new Date(this.now()).toISOString();
      this.state = this.openConflictCount(handle.sqlite) > 0 ? 'conflict' : 'idle';
    } catch (error) {
      this.handleTickError(error);
    } finally {
      this.running = false;
      if (this.nextRetryAt > 0) this.schedule();
    }
  }

  private handleTickError(error: unknown): void {
    if (error instanceof CloudSessionError && error.code === 'REAUTH_REQUIRED') {
      const first = !this.reauthRequired;
      this.reauthRequired = true;
      this.state = 'reauth';
      this.lastError = '云端登录已失效，请重新登录';
      if (first) this.logger?.('auto-sync.reauth-required', { reason: this.lastError });
      return;
    }
    this.retryCount += 1;
    const backoff = Math.min(60_000, this.retryBaseMs * 2 ** Math.min(this.retryCount - 1, 6));
    this.nextRetryAt = this.now() + backoff;
    if (error instanceof CloudHttpError && error.status >= 500) {
      this.state = 'offline';
    } else if (error instanceof CloudHttpError && error.status === 401) {
      // 旧版云端服务端可能对 /api/teams 写入要求静态 x-daex-token；这不是用户云端登录失效，
      // 保留 error 状态以便按退避重试（云端升级后自动恢复），并向用户展示真实接口与错误原因。
      const isStaticTokenMismatch = Boolean(
        error.serverMessage && /x-daex-token/i.test(error.serverMessage),
      );
      if (isStaticTokenMismatch) {
        this.state = 'error';
      } else {
        this.reauthRequired = true;
        this.nextRetryAt = 0;
        this.state = 'reauth';
      }
    } else {
      this.state = 'error';
    }
    this.lastError = this.safeError(error);
    this.logger?.('auto-sync.error', {
      state: this.state,
      retryCount: this.retryCount,
      error: this.lastError,
    });
  }

  private safeError(error: unknown): string {
    const message = error instanceof Error ? error.message : '同步失败';
    // 防止上游错误正文把 Authorization/token 带进日志或状态接口。
    return message
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
      .replace(/eyJ[A-Za-z0-9._~+/=-]{10,}/g, '[redacted]')
      .slice(0, 300);
  }

  private ensureInitialized(handle: DbHandle): void {
    if (this.initialized) return;
    const sqlite = handle.sqlite;
    this.clientId =
      this.configuredClientId ?? this.stateGet(sqlite, 'client_id') ?? `desktop-${randomUUID()}`;
    this.stateSet(sqlite, 'client_id', this.clientId);
    this.deviceId = `desktop-${this.clientId.slice(-12)}`;
    this.lastLocalSeq = Number(this.stateGet(sqlite, 'last_local_seq') ?? 0) || 0;
    this.synced = Number(this.stateGet(sqlite, 'synced_count') ?? 0) || 0;
    this.pulled = Number(this.stateGet(sqlite, 'pulled_count') ?? 0) || 0;
    this.lastSyncAt = this.stateGet(sqlite, 'last_sync_at');
    this.lastPullAt = this.stateGet(sqlite, 'last_pull_at');
    this.lastPushAt = this.stateGet(sqlite, 'last_push_at');
    this.initialized = true;
  }

  /* ------------------------------------------------------------------ *
   * 团队对齐
   * ------------------------------------------------------------------ */

  private async alignTeams(handle: DbHandle): Promise<void> {
    const sqlite = handle.sqlite;
    const localTeams = sqlite
      .prepare('SELECT id, name, key FROM teams ORDER BY id')
      .all() as Array<{ id: string; name: string; key: string }>;
    if (localTeams.length === 0) {
      this.mappedTeams = [];
      this.mutableTeams = [];
      return;
    }
    await this.loadCloudTeams(false);
    const mapped: AutoSyncTeamStatus[] = [];
    const mutable: typeof this.mutableTeams = [];
    for (const local of localTeams) {
      const existing = findIdMap(sqlite, local.id, 'team', local.id);
      let cloud = existing
        ? this.cloudTeams.find((item) => item.id === existing.cloudId)
        : undefined;
      if (!cloud && existing) {
        // 云端团队已不存在（被删除/换账号）：重新按 key/name 对齐。
        cloud = undefined;
      }
      if (!cloud) {
        cloud =
          this.cloudTeams.find((item) => item.key.toUpperCase() === local.key.toUpperCase()) ??
          this.cloudTeams.find((item) => item.name === local.name);
      }
      if (!cloud) {
        cloud = await this.createCloudTeam(local);
      }
      upsertIdMap(sqlite, {
        teamId: local.id,
        entityType: 'team',
        localId: local.id,
        cloudId: cloud.id,
        clientId: this.clientId,
        localVersion: 1,
      });
      const cursor = Number(this.stateGet(sqlite, `pull_cursor:${local.id}`) ?? 0) || 0;
      mapped.push({
        localTeamId: local.id,
        cloudTeamId: cloud.id,
        name: local.name,
        key: local.key,
        pullCursor: cursor,
      });
      mutable.push({
        localTeamId: local.id,
        cloudTeamId: cloud.id,
        name: local.name,
        key: local.key,
      });
    }
    this.mappedTeams = mapped;
    this.mutableTeams = mutable;
  }

  private async loadCloudTeams(force: boolean): Promise<void> {
    if (!force && this.cloudTeams.length > 0 && this.now() - this.cloudTeamsAt < 30_000) return;
    const body = (await this.requestJson('/api/teams', { method: 'GET' })) as {
      items?: Array<{ id?: unknown; name?: unknown; key?: unknown }>;
    };
    const items = Array.isArray(body.items) ? body.items : [];
    this.cloudTeams = items
      .map((item) => ({
        id: text(item.id) ?? '',
        name: text(item.name) ?? '',
        key: text(item.key) ?? '',
      }))
      .filter((item) => item.id && item.name);
    this.cloudTeamsAt = this.now();
  }

  private async createCloudTeam(local: {
    id: string;
    name: string;
    key: string;
  }): Promise<CloudTeam> {
    const key = this.uniqueTeamKey(local.key);
    try {
      const created = (await this.requestJson('/api/teams', {
        method: 'POST',
        body: JSON.stringify({ name: local.name, key }),
      })) as { id?: unknown; name?: unknown; key?: unknown };
      const team: CloudTeam = {
        id: text(created.id) ?? '',
        name: text(created.name) ?? local.name,
        key: text(created.key) ?? key,
      };
      if (!team.id) throw new Error('云端创建团队响应缺少 id');
      this.cloudTeams.push(team);
      this.cloudTeamsAt = this.now();
      return team;
    } catch (error) {
      // 409：另一台机器/上次进程已经建过；重新拉列表按 key/name 认领。
      if (error instanceof CloudHttpError && error.status === 409) {
        await this.loadCloudTeams(true);
        const existing =
          this.cloudTeams.find((item) => item.key.toUpperCase() === key.toUpperCase()) ??
          this.cloudTeams.find((item) => item.name === local.name);
        if (existing) return existing;
      }
      throw error;
    }
  }

  private uniqueTeamKey(rawKey: string): string {
    const base =
      (
        rawKey
          .toUpperCase()
          .replace(/[^A-Z0-9]/g, '')
          .replace(/^[0-9]+/, '') || 'TEAM'
      ).slice(0, 8) || 'TEAM';
    const used = new Set(this.cloudTeams.map((item) => item.key.toUpperCase()));
    let candidate = base;
    let index = 2;
    while (used.has(candidate) || candidate.length < 2) {
      candidate = `${base.slice(0, 8)}${index}`.slice(0, 10);
      index += 1;
    }
    return candidate.length >= 2 ? candidate : 'TEAM';
  }

  /* ------------------------------------------------------------------ *
   * 全量上云（幂等）
   * ------------------------------------------------------------------ */

  private async runFullImport(handle: DbHandle): Promise<void> {
    const sqlite = handle.sqlite;
    // 先记下边界：全量导入本身已经代表当前库快照，历史事件不必再推一遍。
    const boundary = Number(
      (
        sqlite.prepare('SELECT MAX(seq) AS seq FROM sync_changes').get() as {
          seq: number | null;
        }
      ).seq ?? 0,
    );
    this.setLastLocalSeq(sqlite, boundary);
    if (this.mutableTeams.length === 0) return;

    for (const team of this.mutableTeams) {
      const teamItem: ImportItem = {
        entityType: 'team',
        localId: team.localTeamId,
        localVersion: 1,
        fields: { cloudTeamId: team.cloudTeamId, name: team.name, key: team.key },
      };
      await this.applyImport(team, [teamItem]);

      for (const entityType of IMPORT_ORDER) {
        if (entityType === 'team') continue;
        let offset = 0;
        for (;;) {
          const page = exportLocalSync(sqlite, team.localTeamId, {
            offset,
            limit: this.batchSize,
            entityTypes: [entityType],
          });
          if (page.items.length === 0) break;
          const result = await this.applyImport(team, page.items as ImportItem[]);
          this.recordImportResults(handle, team.localTeamId, page.items as ImportItem[], result);
          offset += page.items.length;
          if (!page.hasMore) break;
        }
      }
    }
  }

  private async applyImport(
    team: { localTeamId: string; cloudTeamId: string },
    items: ImportItem[],
    resolutions?: Record<string, 'local' | 'cloud'>,
  ): Promise<{ results: ImportResult[] }> {
    if (items.length === 0) return { results: [] };
    const body = (await this.requestJson('/api/sync/import/apply', {
      method: 'POST',
      body: JSON.stringify({
        clientId: this.clientId,
        teamId: team.cloudTeamId,
        items,
        ...(resolutions ? { resolutions } : {}),
      }),
    })) as { results?: ImportResult[] };
    return { results: Array.isArray(body.results) ? body.results : [] };
  }

  private recordImportResults(
    handle: DbHandle,
    localTeamId: string,
    items: ImportItem[],
    result: { results: ImportResult[] },
  ): void {
    const byKey = new Map(items.map((item) => [`${item.entityType}:${item.localId}`, item]));
    const sqlite = handle.sqlite;
    let advanced = 0;
    for (const item of result.results) {
      const payload = byKey.get(`${item.entityType}:${item.localId}`);
      if (!payload) continue;
      if (item.cloudId) {
        this.persistMapping(
          localTeamId,
          item.entityType,
          item.localId,
          item.cloudId,
          payload.localVersion,
        );
      }
      if (item.action === 'error' || item.action === 'conflict') {
        this.addConflict(sqlite, {
          teamId: localTeamId,
          entityType: item.entityType,
          entityId: item.localId,
          cloudEntityId: item.cloudId ?? null,
          field: '*',
          localValue: payload.fields,
          remoteValue: item.cloudId ? { cloudId: item.cloudId } : null,
          remoteVersion: item.version ?? 0,
          localSeq: null,
          remoteSeq: null,
          reason:
            item.error ?? (item.action === 'conflict' ? '云端存在同编号/同 slug 实体' : '导入失败'),
          payload,
        });
      } else {
        advanced += 1;
      }
    }
    if (advanced > 0) {
      this.synced += advanced;
      this.stateSet(sqlite, 'synced_count', String(this.synced));
      this.lastPushAt = new Date(this.now()).toISOString();
      this.stateSet(sqlite, 'last_push_at', this.lastPushAt);
    }
  }

  private persistMapping(
    localTeamId: string,
    entityType: string,
    localId: string,
    cloudId: string,
    localVersion: number,
  ): void {
    if (!isSyncIdEntityType(entityType)) return;
    upsertIdMap(this.db().sqlite, {
      teamId: localTeamId,
      entityType,
      localId,
      cloudId,
      clientId: this.clientId,
      localVersion: Math.max(1, localVersion),
    });
  }

  /* ------------------------------------------------------------------ *
   * 本地增量 push
   * ------------------------------------------------------------------ */

  private pendingCount(sqlite: Sqlite): number {
    return Number(
      (
        sqlite
          .prepare('SELECT COUNT(*) AS n FROM sync_changes WHERE seq > ?')
          .get(this.lastLocalSeq) as { n: number }
      ).n,
    );
  }

  private setLastLocalSeq(sqlite: Sqlite, seq: number): void {
    this.lastLocalSeq = Math.max(this.lastLocalSeq, seq);
    this.stateSet(sqlite, 'last_local_seq', String(this.lastLocalSeq));
  }

  private async pushPending(handle: DbHandle): Promise<void> {
    const sqlite = handle.sqlite;
    for (;;) {
      const rows = sqlite
        .prepare('SELECT * FROM sync_changes WHERE seq > ? ORDER BY seq ASC LIMIT ?')
        .all(this.lastLocalSeq, this.batchSize) as ChangeRow[];
      if (rows.length === 0) return;
      const prepared: Array<{ row: ChangeRow; mutation: Record<string, unknown> }> = [];
      for (const row of rows) {
        const mutation = this.mutationFor(row, sqlite);
        if (!mutation) continue;
        // 有未裁决冲突的实体/字段绝不自动推送，否则会在用户选择前覆盖云端或本地。
        const open = sqlite
          .prepare(
            "SELECT field FROM sync_worker_conflicts WHERE status = 'open' AND entity_type = ? AND entity_id = ?",
          )
          .all(row.entity_type, row.entity_id) as Array<{ field: string }>;
        if (open.some((item) => item.field === '*')) continue;
        if (open.length > 0) {
          const fields = { ...(mutation['fields'] as Record<string, unknown>) };
          for (const conflict of open) delete fields[conflict.field];
          if (Object.keys(fields).length === 0) continue;
          mutation['fields'] = fields;
        }
        prepared.push({ row, mutation });
      }
      const mutations = prepared.map((item) => item.mutation);
      if (mutations.length === 0) {
        this.setLastLocalSeq(sqlite, Number(rows[rows.length - 1]!.seq));
        continue;
      }
      const body = (await this.requestJson('/api/sync/push', {
        method: 'POST',
        body: JSON.stringify({
          clientId: this.clientId,
          deviceId: this.deviceId,
          mutations,
        }),
      })) as {
        results?: Array<{
          mutationId: string;
          ok: boolean;
          entityId: string;
          version?: number;
          error?: string;
          conflicts?: Array<{ field: string; winner: string; existing?: unknown }>;
        }>;
      };
      const resultById = new Map(
        (body.results ?? []).map((item) => [item.mutationId, item] as const),
      );
      let advanced = 0;
      for (const { row, mutation } of prepared) {
        const result = resultById.get(String(mutation.id));
        const op = String(mutation.op);
        if (result?.ok) {
          advanced += 1;
          this.synced += 1;
          if (op === 'create' && result.entityId) {
            this.persistMapping(
              row.team_id ?? this.teamForEntity(sqlite, row),
              row.entity_type,
              row.entity_id,
              result.entityId,
              Number(row.version),
            );
          }
          for (const conflict of result.conflicts ?? []) {
            if (conflict.winner !== 'existing') continue;
            const fields = this.parseJson(row.fields_json) as Record<string, unknown>;
            this.addConflict(sqlite, {
              teamId: row.team_id ?? '',
              entityType: row.entity_type,
              entityId: row.entity_id,
              cloudEntityId: result.entityId ?? null,
              field: conflict.field,
              localValue: fields[conflict.field],
              remoteValue: conflict.existing,
              remoteVersion: Number(result.version ?? row.version),
              localSeq: Number(row.seq),
              remoteSeq: null,
              reason: '云端已有更新的同字段值',
            });
          }
        } else if (result) {
          advanced += 1;
          const fields = this.parseJson(row.fields_json) as Record<string, unknown>;
          this.addConflict(sqlite, {
            teamId: row.team_id ?? '',
            entityType: row.entity_type,
            entityId: row.entity_id,
            cloudEntityId: result.entityId ?? null,
            field: '*',
            localValue: fields,
            remoteValue: null,
            remoteVersion: Number(result.version ?? 0),
            localSeq: Number(row.seq),
            remoteSeq: null,
            reason: result.error ?? '云端拒绝该变更',
          });
        } else {
          // 旧服务端没有 results：按整批成功处理。
          advanced += 1;
          this.synced += 1;
        }
      }
      this.setLastLocalSeq(sqlite, Number(rows[rows.length - 1]!.seq));
      this.stateSet(sqlite, 'synced_count', String(this.synced));
      this.lastPushAt = new Date(this.now()).toISOString();
      this.stateSet(sqlite, 'last_push_at', this.lastPushAt);
      if (advanced === 0 && rows.length < this.batchSize) return;
    }
  }

  private teamForEntity(sqlite: Sqlite, row: ChangeRow): string {
    if (row.team_id) return row.team_id;
    if (row.entity_type === 'issue') {
      const issue = sqlite
        .prepare('SELECT team_id AS teamId FROM issues WHERE id = ?')
        .get(row.entity_id) as { teamId: string } | undefined;
      if (issue) return issue.teamId;
    }
    return this.mutableTeams[0]?.localTeamId ?? '';
  }

  private mutationFor(row: ChangeRow, sqlite: Sqlite): Record<string, unknown> | null {
    if (!isSyncEntityType(row.entity_type)) return null;
    const localTeamId = row.team_id ?? this.teamForEntity(sqlite, row);
    const cloudTeamId =
      this.mutableTeams.find((team) => team.localTeamId === localTeamId)?.cloudTeamId ?? '';
    const eventFields = this.parseJson(row.fields_json) as Record<string, unknown>;
    const op = row.op === 'create' || row.op === 'delete' ? row.op : 'update';
    const fields =
      op === 'create'
        ? this.fullFields(sqlite, row.entity_type, row.entity_id, cloudTeamId)
        : eventFields;
    if (!fields) return null;
    if (op === 'create' && !cloudTeamId) return null;
    return {
      id: `pc-${this.clientId.slice(0, 8)}-${row.seq}`,
      entityType: row.entity_type,
      entityId: row.entity_id,
      op,
      fields,
      baseVersion: Math.max(0, Number(row.version) || 0),
      clientAt: row.client_at,
      deviceId: this.deviceId,
      clientId: this.clientId,
    };
  }

  private fullFields(
    sqlite: Sqlite,
    entityType: SyncEntityType,
    localId: string,
    cloudTeamId: string,
  ): Record<string, unknown> | null {
    if (entityType === 'issue') {
      const row = sqlite
        .prepare(
          `SELECT id, identifier, title, description, state, priority, assignee_type,
                  assignee_id, project_id, milestone_id, parent_id, estimate, due_at,
                  archived_at, created_at, updated_at
             FROM issues WHERE id = ?`,
        )
        .get(localId) as Record<string, unknown> | undefined;
      if (!row) return null;
      return {
        teamId: cloudTeamId,
        identifier: row['identifier'],
        title: row['title'],
        description: row['description'],
        state: row['state'],
        priority: row['priority'],
        assigneeType: row['assignee_type'],
        assigneeId: row['assignee_id'],
        projectId: row['project_id'],
        milestoneId: row['milestone_id'],
        parentId: row['parent_id'],
        estimate: row['estimate'],
        dueAt: row['due_at'],
        archivedAt: row['archived_at'],
        createdAt: row['created_at'],
        updatedAt: row['updated_at'],
      };
    }
    if (entityType === 'project') {
      const row = sqlite
        .prepare(
          `SELECT id, name, slug, description, state, priority, health, lead_id,
                  start_at, target_at, archived_at, created_at, updated_at
             FROM projects WHERE id = ?`,
        )
        .get(localId) as Record<string, unknown> | undefined;
      if (!row) return null;
      const localTeamIds = (
        sqlite
          .prepare('SELECT team_id AS teamId FROM project_teams WHERE project_id = ?')
          .all(localId) as Array<{ teamId: string }>
      ).map((item) => item.teamId);
      const cloudTeamIds = localTeamIds
        .map(
          (teamId) =>
            this.mutableTeams.find((team) => team.localTeamId === teamId)?.cloudTeamId ?? '',
        )
        .filter(Boolean);
      return {
        teamId: cloudTeamId,
        teamIds: cloudTeamIds.length > 0 ? cloudTeamIds : [cloudTeamId],
        name: row['name'],
        slug: row['slug'],
        description: row['description'],
        state: row['state'],
        priority: row['priority'],
        health: row['health'],
        leadId: row['lead_id'],
        startAt: row['start_at'],
        targetAt: row['target_at'],
        archivedAt: row['archived_at'],
        createdAt: row['created_at'],
        updatedAt: row['updated_at'],
      };
    }
    if (entityType === 'milestone') {
      const row = sqlite
        .prepare(
          `SELECT id, project_id, name, description, target_at, state, position,
                  created_at, updated_at
             FROM milestones WHERE id = ?`,
        )
        .get(localId) as Record<string, unknown> | undefined;
      if (!row) return null;
      return {
        projectId: row['project_id'],
        name: row['name'],
        description: row['description'],
        targetAt: row['target_at'],
        state: row['state'],
        position: row['position'],
        createdAt: row['created_at'],
        updatedAt: row['updated_at'],
      };
    }
    const row = sqlite
      .prepare(
        `SELECT id, issue_id, author_type, author_id, body, parent_id, edited_at,
                created_at, updated_at
           FROM comments WHERE id = ?`,
      )
      .get(localId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      issueId: row['issue_id'],
      body: row['body'],
      authorType: row['author_type'],
      authorId: row['author_id'],
      parentId: row['parent_id'],
      editedAt: row['edited_at'],
      createdAt: row['created_at'],
      updatedAt: row['updated_at'],
    };
  }

  /* ------------------------------------------------------------------ *
   * 云端增量 pull / 本地回写
   * ------------------------------------------------------------------ */

  private async pullAll(handle: DbHandle): Promise<void> {
    for (const team of this.mutableTeams) {
      await this.pullTeam(handle, team);
    }
  }

  private async pullTeam(
    handle: DbHandle,
    team: { localTeamId: string; cloudTeamId: string },
  ): Promise<void> {
    const sqlite = handle.sqlite;
    let cursor = Number(this.stateGet(sqlite, `pull_cursor:${team.localTeamId}`) ?? 0) || 0;
    for (let pageNo = 0; pageNo < 200; pageNo += 1) {
      let body: {
        changes?: PulledChange[];
        nextCursor?: number;
        hasMore?: boolean;
      };
      try {
        body = (await this.requestJson(
          `/api/sync/pull?cursor=${cursor}&limit=200&team=${encodeURIComponent(team.cloudTeamId)}`,
          { method: 'GET' },
        )) as typeof body;
      } catch (error) {
        if (error instanceof CloudHttpError && error.status === 410) {
          // 游标过期：从 0 重放；已应用事件按版本/own-clientId 幂等跳过。
          cursor = 0;
          this.stateSet(sqlite, `pull_cursor:${team.localTeamId}`, '0');
          continue;
        }
        throw error;
      }
      const changes = Array.isArray(body.changes) ? body.changes : [];
      for (const change of changes) {
        if (!change || typeof change.entityId !== 'string') continue;
        if (change.clientId && change.clientId === this.clientId) continue;
        try {
          this.applyRemoteChange(sqlite, team.localTeamId, change);
        } catch (error) {
          // 单条坏数据不能卡住整页游标：记冲突后继续，下一次拉取不重复整页。
          this.addConflict(sqlite, {
            teamId: team.localTeamId,
            entityType: String(change.entityType),
            entityId: String(change.entityId),
            cloudEntityId: String(change.entityId),
            field: '*',
            localValue: null,
            remoteValue: change.fields ?? null,
            remoteVersion: Number(change.version ?? 0),
            localSeq: null,
            remoteSeq: Number(change.seq),
            reason: this.safeError(error),
          });
        }
      }
      const nextCursor = Number(body.nextCursor ?? cursor);
      cursor = Number.isFinite(nextCursor) ? nextCursor : cursor;
      this.stateSet(sqlite, `pull_cursor:${team.localTeamId}`, String(cursor));
      if (changes.length > 0) {
        this.pulled += changes.length;
        this.stateSet(sqlite, 'pulled_count', String(this.pulled));
      }
      if (!body.hasMore) break;
    }
    this.lastPullAt = new Date(this.now()).toISOString();
    this.stateSet(sqlite, 'last_pull_at', this.lastPullAt);
    const mapped = this.mappedTeams.find((item) => item.localTeamId === team.localTeamId);
    if (mapped) mapped.pullCursor = cursor;
  }

  private applyRemoteChange(sqlite: Sqlite, localTeamId: string, change: PulledChange): void {
    // 回写远端事件时任何嵌套的 recordChange 都不得再生成 sync_changes（TAN-11175 防回环）。
    withSyncEventSuppression(() => this.applyRemoteChangeInner(sqlite, localTeamId, change));
  }

  private applyRemoteChangeInner(sqlite: Sqlite, localTeamId: string, change: PulledChange): void {
    if (!isSyncEntityType(change.entityType)) return;
    const entityType = change.entityType;
    const cloudId = change.entityId;
    const existingMap = findIdMapByCloud(sqlite, entityType, cloudId);
    let localId = existingMap?.localId ?? (entityType === 'comment' ? cloudId : '');
    const op = change.op === 'delete' ? 'delete' : change.op === 'create' ? 'create' : 'update';
    if (!localId && op !== 'create') {
      this.addConflict(sqlite, {
        teamId: localTeamId,
        entityType,
        entityId: cloudId,
        cloudEntityId: cloudId,
        field: '*',
        localValue: null,
        remoteValue: change.fields,
        remoteVersion: Number(change.version ?? 0),
        localSeq: null,
        remoteSeq: Number(change.seq),
        reason: '本地没有该云端实体的 ID 映射，已保留远端变更等待处理',
      });
      return;
    }
    if (!localId) {
      localId = entityType === 'comment' ? cloudId : randomUUID();
    }
    const pending = this.pendingLocalChanges(sqlite, entityType, localId);
    const conflictFields = this.detectConflicts(pending, change, op);
    if (conflictFields.includes('*')) return;
    const fields: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(change.fields ?? {})) {
      if (conflictFields.includes(key)) continue;
      fields[key] = value;
    }
    for (const field of conflictFields) {
      const localValue = this.pendingFieldValue(pending, field);
      this.addConflict(sqlite, {
        teamId: localTeamId,
        entityType,
        entityId: localId,
        cloudEntityId: cloudId,
        field,
        localValue,
        remoteValue: change.fields?.[field],
        remoteVersion: Number(change.version ?? 0),
        localSeq: pending[pending.length - 1]?.seq ?? null,
        remoteSeq: Number(change.seq),
        reason: '本地待推送变更与云端更新撞在同一字段',
      });
    }

    if (entityType === 'issue') {
      this.applyRemoteIssue(sqlite, localTeamId, localId, cloudId, op, fields, change);
    } else if (entityType === 'comment') {
      this.applyRemoteComment(sqlite, localTeamId, localId, cloudId, op, fields, change);
    } else if (entityType === 'project') {
      this.applyRemoteProject(sqlite, localTeamId, localId, cloudId, op, fields, change);
    } else {
      this.applyRemoteMilestone(sqlite, localTeamId, localId, cloudId, op, fields, change);
    }
  }

  private pendingLocalChanges(sqlite: Sqlite, entityType: string, localId: string): ChangeRow[] {
    return sqlite
      .prepare(
        `SELECT * FROM sync_changes
          WHERE seq > ? AND entity_type = ? AND entity_id = ?
          ORDER BY seq ASC`,
      )
      .all(this.lastLocalSeq, entityType, localId) as ChangeRow[];
  }

  private pendingFieldValue(pending: ChangeRow[], field: string): unknown {
    for (let index = pending.length - 1; index >= 0; index -= 1) {
      const fields = this.parseJson(pending[index]!.fields_json) as Record<string, unknown>;
      if (field in fields) return fields[field];
    }
    return null;
  }

  private detectConflicts(
    pending: ChangeRow[],
    change: PulledChange,
    remoteOp: 'create' | 'update' | 'delete',
  ): string[] {
    if (pending.length === 0) return [];
    const remoteDeleted = remoteOp === 'delete' || change.fields?.['deleted'] === true;
    const localDeleted = pending.some((row) => row.op === 'delete');
    if (remoteDeleted || localDeleted) {
      // 一端删除、另一端仍在编辑：整条保留，交给人决定。
      return remoteDeleted === localDeleted ? [] : ['*'];
    }
    const conflicts: string[] = [];
    for (const row of pending) {
      const localFields = this.parseJson(row.fields_json) as Record<string, unknown>;
      for (const [field, remoteValue] of Object.entries(change.fields ?? {})) {
        if (field === 'deleted' || field === 'teamId') continue;
        if (!(field in localFields)) continue;
        if (!sameValue(localFields[field], remoteValue)) conflicts.push(field);
      }
    }
    return [...new Set(conflicts)];
  }

  private applyRemoteIssue(
    sqlite: Sqlite,
    localTeamId: string,
    localId: string,
    cloudId: string,
    op: 'create' | 'update' | 'delete',
    fields: Record<string, unknown>,
    change: PulledChange,
  ): void {
    const now = new Date(this.now()).toISOString();
    const existing = sqlite.prepare('SELECT * FROM issues WHERE id = ?').get(localId) as
      Record<string, unknown> | undefined;
    if (op === 'delete') {
      if (existing) {
        sqlite.prepare('DELETE FROM issues WHERE id = ?').run(localId);
        recordTombstone(sqlite, {
          entityType: 'issue',
          entityId: localId,
          teamId: localTeamId,
          version: Number(change.version ?? existing['version'] ?? 1),
          deletedAt: now,
          clientId: 'cloud-pull',
          deviceId: this.deviceId,
        });
        this.syncMapping(localTeamId, 'issue', localId, cloudId);
      }
      return;
    }
    if (!existing && op === 'create') {
      const normalized = normalizeIssueFields(fields, now);
      if (!normalized.ok) {
        this.addConflict(sqlite, {
          teamId: localTeamId,
          entityType: 'issue',
          entityId: localId,
          cloudEntityId: cloudId,
          field: '*',
          localValue: null,
          remoteValue: fields,
          remoteVersion: Number(change.version ?? 0),
          localSeq: null,
          remoteSeq: Number(change.seq),
          reason: normalized.error,
        });
        return;
      }
      const values = normalized.fields;
      const projectId = this.remoteRef(sqlite, 'project', values.projectId, localTeamId);
      const milestoneId = this.remoteRef(sqlite, 'milestone', values.milestoneId, localTeamId);
      const parentId = this.remoteRef(sqlite, 'issue', values.parentId, localTeamId);
      const identifier = this.uniqueIdentifier(sqlite, localTeamId, values.identifier);
      sqlite
        .prepare(
          `INSERT INTO issues
             (id, identifier, title, description, state, priority, assignee_type, assignee_id,
              creator_type, creator_id, team_id, project_id, milestone_id, parent_id,
              estimate, due_at, archived_at, created_at, updated_at, version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          localId,
          identifier,
          values.title,
          values.description,
          values.state,
          values.priority,
          values.assigneeType,
          values.assigneeId,
          text(fields['creatorType']) ?? 'user',
          text(fields['creatorId']) ?? 'cloud',
          localTeamId,
          projectId,
          milestoneId,
          parentId,
          values.estimate,
          values.dueAt,
          values.archivedAt,
          values.createdAt,
          values.updatedAt,
          Math.max(1, Number(change.version ?? 1)),
        );
      observeIssueIdentifier(sqlite, localTeamId, identifier);
      this.syncMapping(localTeamId, 'issue', localId, cloudId);
      this.addActivity(sqlite, 'issue.synced', localId, now, [
        { field: 'source', from: null, to: 'cloud' },
      ]);
      return;
    }
    if (!existing) return;
    const updates: Record<string, unknown> = {};
    for (const [field, column] of Object.entries(ISSUE_FIELD_COLUMNS)) {
      if (!(field in fields)) continue;
      if (field === 'projectId' || field === 'milestoneId' || field === 'parentId') {
        updates[column] = this.remoteRef(
          sqlite,
          field === 'projectId' ? 'project' : field === 'milestoneId' ? 'milestone' : 'issue',
          fields[field],
          localTeamId,
        );
      } else {
        updates[column] = this.normalizeIssueColumn(field, fields[field]);
      }
    }
    if (Object.keys(updates).length === 0) return;
    const columns = Object.keys(updates);
    const version = Math.max(Number(existing['version'] ?? 1) + 1, Number(change.version ?? 0));
    sqlite
      .prepare(
        `UPDATE issues SET ${columns.map((column) => `"${column}" = ?`).join(', ')},
           version = ?, updated_at = ? WHERE id = ?`,
      )
      .run(...columns.map((column) => updates[column]), version, now, localId);
    this.addActivity(
      sqlite,
      'issue.synced',
      localId,
      now,
      Object.entries(updates).map(([column, to]) => ({
        field: column,
        from: existing[column],
        to,
      })),
    );
  }

  private normalizeIssueColumn(field: string, value: unknown): unknown {
    if (field === 'assigneeType') {
      return value === 'user' || value === 'agent' ? value : null;
    }
    if (field === 'state') {
      return ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled'].includes(
        String(value ?? ''),
      )
        ? value
        : 'backlog';
    }
    if (field === 'priority') {
      return ['none', 'low', 'medium', 'high', 'urgent'].includes(String(value ?? ''))
        ? value
        : 'none';
    }
    return value ?? null;
  }

  private applyRemoteComment(
    sqlite: Sqlite,
    localTeamId: string,
    localId: string,
    cloudId: string,
    op: 'create' | 'update' | 'delete',
    fields: Record<string, unknown>,
    change: PulledChange,
  ): void {
    const now = new Date(this.now()).toISOString();
    const existing = sqlite.prepare('SELECT * FROM comments WHERE id = ?').get(localId) as
      Record<string, unknown> | undefined;
    if (op === 'delete') {
      if (existing) {
        sqlite
          .prepare(
            'UPDATE comments SET deleted_at = ?, updated_at = ?, version = MAX(version + 1, ?) WHERE id = ?',
          )
          .run(now, now, Number(change.version ?? 1), localId);
      }
      return;
    }
    if (!existing && op === 'create') {
      const issueId = this.remoteRef(sqlite, 'issue', fields['issueId'], localTeamId);
      if (!issueId) {
        this.addConflict(sqlite, {
          teamId: localTeamId,
          entityType: 'comment',
          entityId: localId,
          cloudEntityId: cloudId,
          field: '*',
          localValue: null,
          remoteValue: fields,
          remoteVersion: Number(change.version ?? 0),
          localSeq: null,
          remoteSeq: Number(change.seq),
          reason: '评论父事项尚未映射到本地',
        });
        return;
      }
      const normalized = normalizeCommentFields({ ...fields, issueId }, now, 'cloud');
      if (!normalized.ok) return;
      const parentId = this.remoteRef(sqlite, 'comment', normalized.fields.parentId, localTeamId);
      sqlite
        .prepare(
          `INSERT INTO comments
             (id, issue_id, author_type, author_id, body, parent_id, edited_at, deleted_at,
              created_at, updated_at, version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          localId,
          issueId,
          normalized.fields.authorType,
          normalized.fields.authorId,
          normalized.fields.body,
          parentId,
          normalized.fields.editedAt,
          normalized.fields.deletedAt,
          normalized.fields.createdAt,
          normalized.fields.updatedAt,
          Math.max(1, Number(change.version ?? 1)),
        );
      this.syncMapping(localTeamId, 'comment', localId, cloudId);
      return;
    }
    if (!existing) return;
    const updates: Record<string, unknown> = {};
    for (const [field, column] of Object.entries(COMMENT_FIELD_COLUMNS)) {
      if (!(field in fields)) continue;
      updates[column] = fields[field] ?? null;
    }
    if (fields['deleted'] === true) updates['deleted_at'] = now;
    if (Object.keys(updates).length === 0) return;
    const columns = Object.keys(updates);
    sqlite
      .prepare(
        `UPDATE comments SET ${columns.map((column) => `"${column}" = ?`).join(', ')},
           version = MAX(version + 1, ?), updated_at = ? WHERE id = ?`,
      )
      .run(...columns.map((column) => updates[column]), Number(change.version ?? 1), now, localId);
  }

  private applyRemoteProject(
    sqlite: Sqlite,
    localTeamId: string,
    localId: string,
    cloudId: string,
    op: 'create' | 'update' | 'delete',
    fields: Record<string, unknown>,
    change: PulledChange,
  ): void {
    const now = new Date(this.now()).toISOString();
    const existing = sqlite.prepare('SELECT * FROM projects WHERE id = ?').get(localId) as
      Record<string, unknown> | undefined;
    if (op === 'delete') {
      if (existing) {
        sqlite.prepare('DELETE FROM projects WHERE id = ?').run(localId);
        recordTombstone(sqlite, {
          entityType: 'project',
          entityId: localId,
          teamId: localTeamId,
          version: Number(change.version ?? 1),
          deletedAt: now,
          clientId: 'cloud-pull',
          deviceId: this.deviceId,
        });
      }
      return;
    }
    const normalized = normalizeProjectFields(fields);
    if (!normalized.ok) {
      this.addConflict(sqlite, {
        teamId: localTeamId,
        entityType: 'project',
        entityId: localId,
        cloudEntityId: cloudId,
        field: '*',
        localValue: null,
        remoteValue: fields,
        remoteVersion: Number(change.version ?? 0),
        localSeq: null,
        remoteSeq: Number(change.seq),
        reason: normalized.error,
      });
      return;
    }
    const values = normalized.fields;
    if (!existing && op === 'create') {
      const slug = this.uniqueSlug(sqlite, values.slug ?? values.name);
      sqlite
        .prepare(
          `INSERT INTO projects
             (id, name, slug, description, state, priority, health, lead_id, team_id,
              start_at, target_at, archived_at, created_at, updated_at, version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          localId,
          values.name,
          slug,
          values.description,
          values.state,
          values.priority,
          values.health,
          values.leadId,
          localTeamId,
          values.startAt,
          values.targetAt,
          values.archivedAt,
          now,
          now,
          Math.max(1, Number(change.version ?? 1)),
        );
      sqlite
        .prepare(
          `INSERT OR IGNORE INTO project_teams (project_id, team_id, is_primary) VALUES (?, ?, 1)`,
        )
        .run(localId, localTeamId);
      this.syncMapping(localTeamId, 'project', localId, cloudId);
      return;
    }
    if (!existing) return;
    const updates: Record<string, unknown> = {};
    for (const [field, column] of Object.entries(PROJECT_FIELD_COLUMNS)) {
      if (!(field in fields)) continue;
      updates[column] = fields[field] ?? null;
    }
    if (Object.keys(updates).length > 0) {
      const columns = Object.keys(updates);
      sqlite
        .prepare(
          `UPDATE projects SET ${columns.map((column) => `"${column}" = ?`).join(', ')},
             version = MAX(version + 1, ?), updated_at = ? WHERE id = ?`,
        )
        .run(
          ...columns.map((column) => updates[column]),
          Number(change.version ?? 1),
          now,
          localId,
        );
    }
  }

  private applyRemoteMilestone(
    sqlite: Sqlite,
    localTeamId: string,
    localId: string,
    cloudId: string,
    op: 'create' | 'update' | 'delete',
    fields: Record<string, unknown>,
    change: PulledChange,
  ): void {
    const now = new Date(this.now()).toISOString();
    const existing = sqlite.prepare('SELECT * FROM milestones WHERE id = ?').get(localId) as
      Record<string, unknown> | undefined;
    if (op === 'delete') {
      if (existing) sqlite.prepare('DELETE FROM milestones WHERE id = ?').run(localId);
      return;
    }
    const normalized = normalizeMilestoneFields(fields, now);
    if (!normalized.ok) return;
    const values = normalized.fields;
    if (!existing && op === 'create') {
      const projectId = this.remoteRef(sqlite, 'project', values.projectId, localTeamId);
      if (!projectId) {
        this.addConflict(sqlite, {
          teamId: localTeamId,
          entityType: 'milestone',
          entityId: localId,
          cloudEntityId: cloudId,
          field: '*',
          localValue: null,
          remoteValue: fields,
          remoteVersion: Number(change.version ?? 0),
          localSeq: null,
          remoteSeq: Number(change.seq),
          reason: '里程碑父项目尚未映射到本地',
        });
        return;
      }
      sqlite
        .prepare(
          `INSERT INTO milestones
             (id, project_id, name, description, target_at, state, position,
              created_at, updated_at, version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          localId,
          projectId,
          values.name,
          values.description,
          values.targetAt,
          values.state,
          values.position,
          values.createdAt,
          values.updatedAt,
          Math.max(1, Number(change.version ?? 1)),
        );
      this.syncMapping(localTeamId, 'milestone', localId, cloudId);
      return;
    }
    if (!existing) return;
    const updates: Record<string, unknown> = {};
    for (const [field, column] of Object.entries(MILESTONE_FIELD_COLUMNS)) {
      if (!(field in fields)) continue;
      updates[column] = fields[field] ?? null;
    }
    if (Object.keys(updates).length === 0) return;
    const columns = Object.keys(updates);
    sqlite
      .prepare(
        `UPDATE milestones SET ${columns.map((column) => `"${column}" = ?`).join(', ')},
           version = MAX(version + 1, ?), updated_at = ? WHERE id = ?`,
      )
      .run(...columns.map((column) => updates[column]), Number(change.version ?? 1), now, localId);
  }

  private remoteRef(
    sqlite: Sqlite,
    entityType: SyncIdEntityType,
    cloudId: unknown,
    localTeamId: string,
  ): string | null {
    const id = text(cloudId);
    if (!id) return null;
    const mapped = findIdMapByCloud(sqlite, entityType, id);
    if (mapped) return mapped.localId;
    // 兼容同一份库副本：云端 ID 与本地 ID 相同。
    const direct = this.localRowExists(sqlite, entityType, id);
    if (direct) return id;
    if (entityType === 'team') return localTeamId;
    return null;
  }

  private localRowExists(sqlite: Sqlite, entityType: SyncIdEntityType, id: string): boolean {
    const table =
      entityType === 'issue'
        ? 'issues'
        : entityType === 'comment'
          ? 'comments'
          : entityType === 'project'
            ? 'projects'
            : entityType === 'milestone'
              ? 'milestones'
              : 'teams';
    return Boolean(sqlite.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id));
  }

  private syncMapping(
    localTeamId: string,
    entityType: string,
    localId: string,
    cloudId: string,
  ): void {
    if (!isSyncIdEntityType(entityType)) return;
    if (findIdMapByCloud(this.db().sqlite, entityType, cloudId)) return;
    upsertIdMap(this.db().sqlite, {
      teamId: localTeamId,
      entityType,
      localId,
      cloudId,
      clientId: this.clientId,
      localVersion: 1,
    });
  }

  private uniqueIdentifier(sqlite: Sqlite, localTeamId: string, requested: string | null): string {
    if (requested && !sqlite.prepare('SELECT 1 FROM issues WHERE identifier = ?').get(requested)) {
      return requested;
    }
    return allocateIssueIdentifier(sqlite, localTeamId);
  }

  private uniqueSlug(sqlite: Sqlite, requested: string): string {
    const base =
      requested
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 80) || 'project';
    let candidate = base;
    let index = 2;
    while (sqlite.prepare('SELECT 1 FROM projects WHERE slug = ?').get(candidate)) {
      candidate = `${base}-${index}`;
      index += 1;
    }
    return candidate;
  }

  private addActivity(
    sqlite: Sqlite,
    kind: string,
    issueId: string,
    at: string,
    changes: Array<{ field: string; from: unknown; to: unknown }>,
  ): void {
    try {
      sqlite
        .prepare(
          `INSERT INTO activities (id, kind, actor_type, actor_id, issue_id, changes, metadata, created_at)
           VALUES (?, ?, 'agent', 'cloud-sync', ?, ?, '{}', ?)`,
        )
        .run(randomUUID(), kind, issueId, JSON.stringify(changes), at);
    } catch {
      /* 活动审计失败不能阻塞同步主循环 */
    }
  }

  /* ------------------------------------------------------------------ *
   * 冲突
   * ------------------------------------------------------------------ */

  private openConflictCount(sqlite: Sqlite): number {
    return Number(
      (
        sqlite
          .prepare("SELECT COUNT(*) AS n FROM sync_worker_conflicts WHERE status = 'open'")
          .get() as { n: number }
      ).n,
    );
  }

  private addConflict(
    sqlite: Sqlite,
    input: {
      teamId: string;
      entityType: string;
      entityId: string;
      cloudEntityId: string | null;
      field: string;
      localValue: unknown;
      remoteValue: unknown;
      remoteVersion: number;
      localSeq: number | null;
      remoteSeq: number | null;
      reason: string;
      payload?: ImportItem;
    },
  ): void {
    const duplicate = sqlite
      .prepare(
        `SELECT id FROM sync_worker_conflicts
          WHERE status = 'open' AND team_id = ? AND entity_type = ? AND entity_id = ?
            AND field = ? AND COALESCE(local_seq, -1) = COALESCE(?, -1)
            AND COALESCE(remote_seq, -1) = COALESCE(?, -1)
          LIMIT 1`,
      )
      .get(
        input.teamId,
        input.entityType,
        input.entityId,
        input.field,
        input.localSeq,
        input.remoteSeq,
      );
    if (duplicate) return;
    sqlite
      .prepare(
        `INSERT INTO sync_worker_conflicts
           (id, team_id, entity_type, entity_id, cloud_entity_id, field,
            local_value_json, remote_value_json, remote_version, local_seq, remote_seq,
            status, reason, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        input.teamId,
        input.entityType,
        input.entityId,
        input.cloudEntityId,
        input.field,
        json(input.localValue),
        json(input.remoteValue),
        Math.max(0, Math.trunc(input.remoteVersion || 0)),
        input.localSeq,
        input.remoteSeq,
        input.reason,
        input.payload ? json(input.payload) : null,
        new Date(this.now()).toISOString(),
      );
  }

  private requeueLocal(sqlite: Sqlite, row: ConflictRow): void {
    const value = this.parseJson(row.local_value_json);
    if (row.field === '*' && (!value || typeof value !== 'object')) return;
    const fields = row.field === '*' ? (value as Record<string, unknown>) : { [row.field]: value };
    if (!isSyncEntityType(row.entity_type)) return;
    const now = new Date(this.now()).toISOString();
    appendSyncEvent(sqlite, {
      teamId: row.team_id,
      entityType: row.entity_type,
      entityId: row.entity_id,
      op: 'update',
      fields,
      version: Math.max(1, Number(row.remote_version) + 1),
      clientId: this.clientId,
      deviceId: this.deviceId,
      clientAt: now,
      at: now,
    });
  }

  /** 采用云端时移除本地待推送的冲突字段；整条冲突（*）移除该实体的全部待推送事件。 */
  private dropPendingField(sqlite: Sqlite, row: ConflictRow): void {
    const rows = this.pendingLocalChanges(sqlite, row.entity_type, row.entity_id);
    for (const pending of rows) {
      if (row.field === '*') {
        sqlite.prepare('DELETE FROM sync_changes WHERE seq = ?').run(pending.seq);
        continue;
      }
      const fields = this.parseJson(pending.fields_json) as Record<string, unknown>;
      if (!(row.field in fields)) continue;
      delete fields[row.field];
      if (Object.keys(fields).length === 0) {
        sqlite.prepare('DELETE FROM sync_changes WHERE seq = ?').run(pending.seq);
      } else {
        sqlite
          .prepare('UPDATE sync_changes SET fields_json = ? WHERE seq = ?')
          .run(JSON.stringify(fields), pending.seq);
      }
    }
  }

  private applyConflictRemote(sqlite: Sqlite, row: ConflictRow): void {
    if (!isSyncEntityType(row.entity_type)) return;
    const remote = this.parseJson(row.remote_value_json);
    if (row.field === '*') {
      if (!remote || typeof remote !== 'object') return;
      // 远端删除等整条冲突：仅在明确有字段对象时按 update 回写。
      if (Object.keys(remote as Record<string, unknown>).length === 0) return;
      this.applyRemoteChange(sqlite, row.team_id, {
        seq: row.remote_seq ?? 0,
        entityType: row.entity_type,
        entityId: row.cloud_entity_id ?? row.entity_id,
        op: 'update',
        fields: remote as Record<string, unknown>,
        version: row.remote_version,
      });
      return;
    }
    this.applyRemoteChange(sqlite, row.team_id, {
      seq: row.remote_seq ?? 0,
      entityType: row.entity_type,
      entityId: row.cloud_entity_id ?? row.entity_id,
      op: 'update',
      fields: { [row.field]: remote },
      version: row.remote_version,
    });
  }

  /* ------------------------------------------------------------------ *
   * 云端请求 / 状态持久化
   * ------------------------------------------------------------------ */

  private async requestJson(path: string, init: RequestInit): Promise<unknown> {
    if (!this.session) throw new Error('云端会话不可用');
    const method = (init.method ?? 'GET').toUpperCase();
    const response = await this.session.requestWithAuth(path, {
      ...init,
      headers: {
        accept: 'application/json',
        ...(init.body ? { 'content-type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
    });
    if (!response.ok) {
      const status = response.status;
      const body = await response.json().catch(() => null);
      const errObj =
        body && typeof body === 'object' && !Array.isArray(body)
          ? (body as Record<string, unknown>)['error']
          : null;
      const code =
        errObj &&
        typeof errObj === 'object' &&
        typeof (errObj as Record<string, unknown>)['code'] === 'string'
          ? String((errObj as Record<string, unknown>)['code']).trim().slice(0, 64)
          : undefined;
      const serverMessage =
        errObj &&
        typeof errObj === 'object' &&
        typeof (errObj as Record<string, unknown>)['message'] === 'string'
          ? String((errObj as Record<string, unknown>)['message']).trim().slice(0, 160)
          : undefined;
      const label = `${method} ${path.split('?')[0] ?? path}`;
      const detail = [code, serverMessage].filter(Boolean).join(': ');
      const message = detail
        ? `云端请求失败（HTTP ${status} · ${label} · ${detail}）`
        : `云端请求失败（HTTP ${status} · ${label}）`;
      throw new CloudHttpError(status, message, { path: label, code, serverMessage });
    }
    return response.json();
  }

  private stateGet(sqlite: Sqlite, key: string): string | null {
    const row = sqlite.prepare('SELECT value FROM sync_worker_state WHERE key = ?').get(key) as
      { value: string } | undefined;
    return row?.value ?? null;
  }

  private stateSet(sqlite: Sqlite, key: string, value: string): void {
    sqlite
      .prepare(
        `INSERT INTO sync_worker_state (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, new Date(this.now()).toISOString());
  }

  private parseJson(raw: string | null): unknown {
    if (!raw) return null;
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }
}

export function createAutoSyncWorker(options: AutoSyncWorkerOptions): AutoSyncWorker {
  return new AutoSyncWorker(options);
}
