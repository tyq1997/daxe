/**
 * 客户端同步引擎（TAN-9886 / M6-3；AND-8 扩展）。
 *
 * - outbox 持久化（localStorage/IndexedDB 适配均可）：断网继续入队，恢复后按序推送；
 * - push 失败指数退避，不丢 mutation；成功后清除；服务端按 mutation id 幂等，重试不重复；
 * - pull 用 cursor 增量拉取，成功后推进本地 cursor；
 * - 首次导入的本地 ID ↔ 云端 ID 映射由 SyncIdMap 维护，pull 时把云端 ID 还原成本地 ID；
 * - 重连时先 pull 再 push：同一实体同一字段既有本地待推送修改、又有云端更新时，
 *   生成 conflict 并阻塞该 mutation，必须由用户选择「保留本地」或「采用云端」，
 *   不静默覆盖任何一方；
 * - status：idle / syncing / offline / error / conflict，供 UI 显示「待同步 N 条」。
 */
import type { SyncIdMap } from './id-map.ts';

// 与 @daex/core 的 SyncMutation 结构一致；web 不直接依赖 core，避免打包 Node 侧类型。
export interface SyncMutationLike {
  id: string;
  entityType: 'issue' | 'comment' | 'activity';
  entityId: string;
  op: 'create' | 'update' | 'delete';
  fields: Record<string, unknown>;
  baseVersion: number;
  clientAt: string;
  deviceId: string;
  clientId: string;
}

export interface SyncChangeLike {
  seq: number;
  entityType: string;
  entityId: string;
  op?: 'create' | 'update' | 'delete';
  fields: Record<string, unknown>;
  version?: number;
  clientAt?: string;
  deviceId?: string;
}

export interface SyncApi {
  push(input: { clientId: string; deviceId: string; mutations: SyncMutationLike[] }): Promise<{
    applied: number;
    cursor: number;
    /** 逐条结果；服务端 HTTP 200 也可能单条 ok=false（需要保留在 outbox 重试）。 */
    results?: Array<{ mutationId: string; ok: boolean; entityId?: string; error?: string }>;
  }>;
  pull(cursor: number): Promise<{
    changes: SyncChangeLike[];
    nextCursor: number;
    hasMore: boolean;
  }>;
}

export interface SyncStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** conflict 是 AND-8 新增状态：有冲突待用户选择，不能自动 push。 */
export type SyncStatus = 'idle' | 'syncing' | 'offline' | 'error' | 'conflict';

export interface OutboxItem {
  mutation: SyncMutationLike;
  attempts: number;
  nextAt: number;
  /** 最近一次失败原因，供「失败重试」列表展示。 */
  error?: string;
  /** 存在未解决冲突时阻塞，flush 不推送。 */
  blocked?: boolean;
}

export interface SyncConflict {
  id: string;
  mutationId: string;
  entityType: string;
  /** 本地列表使用的实体 ID（已通过 SyncIdMap 还原）。 */
  entityId: string;
  field: string;
  localValue: unknown;
  remoteValue: unknown;
  remoteVersion: number;
  remoteSeq: number;
  detectedAt: string;
  remoteDeleted?: boolean;
}

export interface SyncFailure {
  mutationId: string;
  entityType: string;
  entityId: string;
  op: SyncMutationLike['op'];
  attempts: number;
  error: string;
  nextAt: number;
}

export interface ConflictResolution {
  conflict: SyncConflict;
  choice: 'local' | 'remote';
  mutation?: SyncMutationLike;
  remote?: {
    entityType: string;
    entityId: string;
    fields: Record<string, unknown>;
    version: number;
    deleted: boolean;
  };
}

export interface SyncEngineOptions {
  api: SyncApi;
  storage?: SyncStorage | null;
  clientId: string;
  deviceId: string;
  now?: () => number;
  maxAttempts?: number;
  baseBackoffMs?: number;
  idMap?: SyncIdMap | null;
  onStatus?: (status: SyncStatus, pending: number) => void;
  /** 无冲突的远端变更，调用方据此刷新本地列表/缓存。 */
  onChanges?: (changes: SyncChangeLike[]) => void;
  onConflicts?: (conflicts: SyncConflict[]) => void;
}

const OUTBOX_KEY = 'daex.sync.outbox.v1';
const CURSOR_KEY = 'daex.sync.cursor.v1';
const CONFLICTS_KEY = 'daex.sync.conflicts.v1';

export class SyncEngine {
  private readonly api: SyncApi;
  private readonly storage: SyncStorage | null;
  private readonly clientId: string;
  private readonly deviceId: string;
  private readonly now: () => number;
  private readonly maxAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly idMap: SyncIdMap | null;
  private readonly onStatus?: SyncEngineOptions['onStatus'];
  private readonly onChanges?: SyncEngineOptions['onChanges'];
  private readonly onConflicts?: SyncEngineOptions['onConflicts'];
  private outbox: OutboxItem[];
  private conflicts: SyncConflict[];
  private cursor: number;
  private status: SyncStatus = 'idle';

  constructor(options: SyncEngineOptions) {
    this.api = options.api;
    this.storage = options.storage ?? null;
    this.clientId = options.clientId;
    this.deviceId = options.deviceId;
    this.now = options.now ?? (() => Date.now());
    this.maxAttempts = options.maxAttempts ?? 5;
    this.baseBackoffMs = options.baseBackoffMs ?? 500;
    this.idMap = options.idMap ?? null;
    this.onStatus = options.onStatus;
    this.onChanges = options.onChanges;
    this.onConflicts = options.onConflicts;
    this.outbox = this.load();
    this.conflicts = this.loadConflicts();
    this.cursor = this.loadCursor();
  }

  private load(): OutboxItem[] {
    try {
      const raw = this.storage?.getItem(OUTBOX_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw) as OutboxItem[];
      return Array.isArray(parsed) ? parsed.filter((item) => item?.mutation?.id) : [];
    } catch {
      return [];
    }
  }

  private loadConflicts(): SyncConflict[] {
    try {
      const raw = this.storage?.getItem(CONFLICTS_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw) as SyncConflict[];
      return Array.isArray(parsed) ? parsed.filter((item) => item?.id && item?.mutationId) : [];
    } catch {
      return [];
    }
  }

  private loadCursor(): number {
    try {
      const raw = this.storage?.getItem(CURSOR_KEY);
      const value = raw ? Number.parseInt(raw, 10) : 0;
      return Number.isFinite(value) && value > 0 ? value : 0;
    } catch {
      return 0;
    }
  }

  private persist(): void {
    try {
      this.storage?.setItem(OUTBOX_KEY, JSON.stringify(this.outbox));
      this.storage?.setItem(CURSOR_KEY, String(this.cursor));
      this.storage?.setItem(CONFLICTS_KEY, JSON.stringify(this.conflicts));
    } catch {
      /* 配额满：内存队列仍可用，下次再试 */
    }
  }

  private setStatus(status: SyncStatus): void {
    this.status = status;
    this.onStatus?.(status, this.outbox.length);
  }

  pending(): number {
    return this.outbox.length;
  }

  currentStatus(): SyncStatus {
    return this.status;
  }

  getCursor(): number {
    return this.cursor;
  }

  listConflicts(): SyncConflict[] {
    return [...this.conflicts];
  }

  /** 失败（已尝试过且带错误）的 mutation；用于「失败重试」列表。 */
  failed(): SyncFailure[] {
    return this.outbox
      .filter((item) => item.attempts > 0 || item.error)
      .map((item) => ({
        mutationId: item.mutation.id,
        entityType: item.mutation.entityType,
        entityId: item.mutation.entityId,
        op: item.mutation.op,
        attempts: item.attempts,
        error: item.error ?? '同步失败',
        nextAt: item.nextAt,
      }));
  }

  /** 手动重试：重置退避与错误；不传 id 时重试全部失败项。 */
  retry(mutationId?: string): number {
    let reset = 0;
    for (const item of this.outbox) {
      if (mutationId && item.mutation.id !== mutationId) continue;
      if (!mutationId && !(item.attempts > 0 || item.error)) continue;
      item.attempts = 0;
      item.nextAt = 0;
      delete item.error;
      reset += 1;
    }
    this.persist();
    if (reset > 0 && this.conflicts.length === 0) this.setStatus('idle');
    return reset;
  }

  /** 离线/在线写操作统一入口：先入队（持久化），再尝试 flush。 */
  enqueue(mutation: SyncMutationLike): void {
    if (!this.outbox.some((item) => item.mutation.id === mutation.id)) {
      this.outbox.push({ mutation, attempts: 0, nextAt: 0 });
      this.persist();
      this.setStatus(this.conflicts.length > 0 ? 'conflict' : 'idle');
    }
  }

  /** 拉取服务端增量；只收集并推进 cursor，冲突判定在 syncNow/receive 中做。 */
  async pull(): Promise<SyncChangeLike[]> {
    const collected: SyncChangeLike[] = [];
    try {
      let hasMore = true;
      while (hasMore) {
        const page = await this.api.pull(this.cursor);
        collected.push(...page.changes);
        this.cursor = page.nextCursor;
        hasMore = page.hasMore;
        this.persist();
      }
      return collected;
    } catch {
      this.setStatus('offline');
      return collected;
    }
  }

  private matchesMutation(item: OutboxItem, change: SyncChangeLike, localId: string): boolean {
    if (item.mutation.entityType !== change.entityType) return false;
    if (item.mutation.entityId === localId || item.mutation.entityId === change.entityId)
      return true;
    return this.idMap?.toCloud('issue', item.mutation.entityId) === change.entityId;
  }

  /**
   * 判定远端变更与本地 outbox 的冲突。
   * - 同实体同字段且值不同：冲突；
   * - 一侧删除、另一侧仍在编辑：冲突（field='*'）；
   * - 不冲突的远端变更返回给调用方应用（entityId 已还原成本地 ID）。
   */
  receive(changes: readonly SyncChangeLike[]): SyncChangeLike[] {
    const applied: SyncChangeLike[] = [];
    const detected: SyncConflict[] = [];
    const at = new Date(this.now()).toISOString();

    // 先清掉已不在 outbox 的历史冲突。
    this.conflicts = this.conflicts.filter((conflict) =>
      this.outbox.some((item) => item.mutation.id === conflict.mutationId),
    );

    for (const change of changes) {
      if (
        change.entityType === 'issue' &&
        (change.op === 'create' || change.op === undefined) &&
        typeof change.fields['localId'] === 'string'
      ) {
        this.idMap?.link('issue', String(change.fields['localId']), change.entityId);
      }
      const localId = this.idMap?.toLocal('issue', change.entityId) ?? change.entityId;
      const related = this.outbox.filter((item) => this.matchesMutation(item, change, localId));
      const deleted = change.op === 'delete' || change.fields['deleted'] === true;
      let conflicted = false;

      for (const item of related) {
        const before = this.conflicts.length;
        if (deleted && item.mutation.op !== 'delete') {
          detected.push({
            id: `${item.mutation.id}::*`,
            mutationId: item.mutation.id,
            entityType: item.mutation.entityType,
            entityId: localId,
            field: '*',
            localValue: item.mutation.fields,
            remoteValue: null,
            remoteVersion: Number(change.version ?? 0),
            remoteSeq: change.seq,
            detectedAt: at,
            remoteDeleted: true,
          });
        } else if (!deleted && item.mutation.op === 'delete') {
          detected.push({
            id: `${item.mutation.id}::*`,
            mutationId: item.mutation.id,
            entityType: item.mutation.entityType,
            entityId: localId,
            field: '*',
            localValue: null,
            remoteValue: change.fields,
            remoteVersion: Number(change.version ?? 0),
            remoteSeq: change.seq,
            detectedAt: at,
          });
        } else {
          for (const [field, localValue] of Object.entries(item.mutation.fields)) {
            if (!(field in change.fields)) continue;
            if (JSON.stringify(localValue) === JSON.stringify(change.fields[field])) continue;
            detected.push({
              id: `${item.mutation.id}::${field}`,
              mutationId: item.mutation.id,
              entityType: item.mutation.entityType,
              entityId: localId,
              field,
              localValue,
              remoteValue: change.fields[field],
              remoteVersion: Number(change.version ?? 0),
              remoteSeq: change.seq,
              detectedAt: at,
            });
          }
        }
        if (
          this.conflicts.length > before ||
          detected.some((c) => c.mutationId === item.mutation.id)
        ) {
          conflicted = true;
        }
      }

      if (!conflicted) applied.push({ ...change, entityId: localId });
    }

    if (detected.length > 0) {
      const byId = new Map(this.conflicts.map((conflict) => [conflict.id, conflict]));
      for (const conflict of detected) byId.set(conflict.id, conflict);
      this.conflicts = [...byId.values()];
    }
    for (const item of this.outbox) {
      item.blocked = this.conflicts.some((conflict) => conflict.mutationId === item.mutation.id);
    }
    this.persist();
    if (this.conflicts.length > 0) this.setStatus('conflict');
    if (applied.length > 0) this.onChanges?.(applied);
    if (detected.length > 0) this.onConflicts?.(this.conflicts);
    return applied;
  }

  /** 推送 outbox；失败的项保留并退避，返回成功应用的数量。 */
  async flush(): Promise<{ pushed: number; failed: number }> {
    if (this.outbox.length === 0) {
      this.setStatus('idle');
      return { pushed: 0, failed: 0 };
    }
    const ready = this.outbox.filter((item) => !item.blocked && item.nextAt <= this.now());
    if (ready.length === 0) {
      this.setStatus(this.conflicts.length > 0 ? 'conflict' : 'idle');
      return { pushed: 0, failed: 0 };
    }
    this.setStatus('syncing');
    let pushed = 0;
    try {
      const result = await this.api.push({
        clientId: this.clientId,
        deviceId: this.deviceId,
        mutations: ready.map((item) => item.mutation),
      });
      // 逐条判定：HTTP 200 也可能有 ok:false（issue 不存在/字段非法），必须保留重试。
      const resultById = new Map((result.results ?? []).map((item) => [item.mutationId, item]));
      const okIds = new Set<string>();
      const failedItems: OutboxItem[] = [];
      for (const item of ready) {
        const itemResult = resultById.get(item.mutation.id);
        // 旧服务端无 results：按整体成功处理，保持兼容。
        if (!itemResult || itemResult.ok) {
          okIds.add(item.mutation.id);
          // create 返回云端 ID：记录映射，后续本地 ID 的 update 可直接复用。
          if (item.mutation.op === 'create' && itemResult?.entityId) {
            this.idMap?.link('issue', item.mutation.entityId, itemResult.entityId);
          }
        } else {
          item.error = itemResult.error ?? '服务端拒绝';
          failedItems.push(item);
        }
      }
      pushed = okIds.size;
      this.outbox = this.outbox.filter((item) => !okIds.has(item.mutation.id));
      for (const item of failedItems) {
        item.attempts += 1;
        item.nextAt =
          this.now() + this.baseBackoffMs * 2 ** Math.min(item.attempts - 1, this.maxAttempts);
      }
      this.persist();
      if (failedItems.length > 0) {
        this.setStatus('error');
        return { pushed, failed: failedItems.length };
      }
      this.setStatus(
        this.conflicts.length > 0 ? 'conflict' : this.outbox.length === 0 ? 'idle' : 'offline',
      );
      return { pushed, failed: 0 };
    } catch (error) {
      const message = error instanceof Error ? error.message : '网络不可用';
      const failed = ready.length;
      for (const item of ready) {
        item.attempts += 1;
        item.error = message;
        item.nextAt =
          this.now() + this.baseBackoffMs * 2 ** Math.min(item.attempts - 1, this.maxAttempts);
      }
      // 超过 maxAttempts 的项保留（不静默丢弃），状态置 error 供 UI 提示。
      this.persist();
      this.setStatus('error');
      return { pushed, failed };
    }
  }

  /** 冲突选择：local=保留本地并重基于最新远端版本；remote=丢弃冲突字段。 */
  resolveConflict(conflictId: string, choice: 'local' | 'remote'): ConflictResolution | null {
    const conflict = this.conflicts.find((item) => item.id === conflictId);
    if (!conflict) return null;
    const index = this.outbox.findIndex((item) => item.mutation.id === conflict.mutationId);
    let mutation: SyncMutationLike | undefined;
    let remote: ConflictResolution['remote'];

    if (choice === 'remote') {
      remote = {
        entityType: conflict.entityType,
        entityId: conflict.entityId,
        fields: conflict.remoteDeleted
          ? {}
          : conflict.field === '*'
            ? (conflict.remoteValue as Record<string, unknown>)
            : { [conflict.field]: conflict.remoteValue },
        version: conflict.remoteVersion,
        deleted: Boolean(conflict.remoteDeleted),
      };
      if (index >= 0) {
        const item = this.outbox[index]!;
        if (conflict.field === '*') {
          this.outbox.splice(index, 1);
        } else {
          const fields = { ...item.mutation.fields };
          delete fields[conflict.field];
          if (Object.keys(fields).length === 0) this.outbox.splice(index, 1);
          else item.mutation = { ...item.mutation, fields };
        }
      }
    } else if (index >= 0) {
      const item = this.outbox[index]!;
      item.mutation = {
        ...item.mutation,
        baseVersion: Math.max(item.mutation.baseVersion, conflict.remoteVersion),
        // 用户明确选择本地：用当前时间重基，服务端字段级 LWW 会接受本次写入。
        clientAt: new Date(this.now()).toISOString(),
      };
      mutation = item.mutation;
    }

    this.conflicts = this.conflicts.filter((item) => item.id !== conflictId);
    for (const item of this.outbox) {
      item.blocked = this.conflicts.some((entry) => entry.mutationId === item.mutation.id);
    }
    this.persist();
    if (this.conflicts.length === 0 && this.status !== 'error') this.setStatus('idle');
    // 用户选择云端后，才把这条远端变更应用到本地列表。
    if (choice === 'remote' && remote) {
      this.onChanges?.([
        {
          seq: conflict.remoteSeq,
          entityType: conflict.entityType,
          entityId: conflict.entityId,
          op: remote.deleted ? 'delete' : 'update',
          fields: remote.deleted ? { deleted: true } : remote.fields,
          version: remote.version,
        },
      ]);
    }
    return { conflict, choice, ...(mutation ? { mutation } : {}), ...(remote ? { remote } : {}) };
  }

  /**
   * 一次性同步：先 pull 并判定冲突，再 push 未被冲突阻塞的 mutation。
   * 顺序不能反：先 push 会让本地旧编辑覆盖手机刚写入的更新。
   */
  async syncNow(): Promise<{ pushed: number; changes: number; conflicts: number }> {
    const pulled = await this.pull();
    const applied = this.receive(pulled);
    const { pushed, failed } = await this.flush();
    if (this.conflicts.length > 0 && failed === 0) this.setStatus('conflict');
    return { pushed, changes: applied.length, conflicts: this.conflicts.length };
  }
}
