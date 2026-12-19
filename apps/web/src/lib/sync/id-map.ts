/**
 * AND-8：浏览器侧本地 ID ↔ 云端 ID 映射（localStorage 持久化）。
 *
 * 首次导入完成后，服务端逐条返回 `cloudId`；这里保存双向映射，pull 到的云端
 * 事件可还原成本地列表使用的 ID，后续离线 mutation 也能先查云端 ID 再入队。
 */

export interface SyncIdStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export type SyncIdEntityType = 'issue';

export interface SyncIdEntry {
  entityType: SyncIdEntityType;
  localId: string;
  cloudId: string;
  updatedAt: string;
}

const DEFAULT_KEY = 'daex.sync.idmap.v1';

export class SyncIdMap {
  private readonly storage: SyncIdStorage | null;
  private readonly key: string;
  private entries: SyncIdEntry[];

  constructor(storage: SyncIdStorage | null = null, key = DEFAULT_KEY) {
    this.storage = storage;
    this.key = key;
    this.entries = this.load();
  }

  private load(): SyncIdEntry[] {
    try {
      const raw = this.storage?.getItem(this.key);
      if (!raw) return [];
      const parsed = JSON.parse(raw) as SyncIdEntry[];
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (item) =>
          item &&
          item.entityType === 'issue' &&
          typeof item.localId === 'string' &&
          typeof item.cloudId === 'string',
      );
    } catch {
      return [];
    }
  }

  private persist(): void {
    try {
      this.storage?.setItem(this.key, JSON.stringify(this.entries));
    } catch {
      /* 配额满：内存映射仍可用 */
    }
  }

  link(
    entityType: SyncIdEntityType,
    localId: string,
    cloudId: string,
    now = new Date().toISOString(),
  ): void {
    if (!localId || !cloudId) return;
    // 一个云端实体只保留一个本地 ID，避免 pull 还原时二义。
    this.entries = this.entries.filter(
      (item) =>
        !(item.entityType === entityType && item.localId === localId) &&
        !(item.entityType === entityType && item.cloudId === cloudId),
    );
    this.entries.push({ entityType, localId, cloudId, updatedAt: now });
    this.persist();
  }

  toCloud(entityType: SyncIdEntityType, localId: string): string | null {
    return (
      this.entries.find((item) => item.entityType === entityType && item.localId === localId)
        ?.cloudId ?? null
    );
  }

  toLocal(entityType: SyncIdEntityType, cloudId: string): string | null {
    return (
      this.entries.find((item) => item.entityType === entityType && item.cloudId === cloudId)
        ?.localId ?? null
    );
  }

  list(): readonly SyncIdEntry[] {
    return [...this.entries];
  }

  merge(entries: readonly SyncIdEntry[]): void {
    for (const entry of entries)
      this.link(entry.entityType, entry.localId, entry.cloudId, entry.updatedAt);
  }

  clear(): void {
    this.entries = [];
    this.persist();
  }
}
