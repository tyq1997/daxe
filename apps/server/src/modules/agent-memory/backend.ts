import { createHash } from 'node:crypto';

/** TAN-11224：统一记忆后端接口，Honcho 与内置 SQLite/FTS5 后端共用。 */
export type MemoryBackendEngine = 'honcho' | 'sqlite-fts5';

export const COMMON_MEMORY_WORKSPACE = 'daxe-installation-common';

export function memoryDigest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 24);
}

// 本机个人账号沿用原安装的记忆分区，已有导入索引和 Honcho 消息无需复制。
export const personalMemoryWorkspace = (ownerId: string) =>
  ownerId === 'local-user' ? COMMON_MEMORY_WORKSPACE : 'daxe-personal-' + memoryDigest(ownerId);

/**
 * TAN-11076：长期记忆的分区键。团队决定 workspace（跨团队拒绝），
 * 用户 + 项目决定 workspace 内的 session（同一用户跨设备共享，不同项目隔离）。
 * connection 只作来源与回执，不参与分区，避免记忆覆盖 C01 的原会话标识。
 */
export interface MemoryScopeKey {
  userId: string;
  teamId: string;
  projectId?: string | null;
  shared?: boolean;
}

export interface MemoryRecord {
  key: string;
  title: string;
  content: string;
}

export type MemoryScopeType = 'team' | 'project' | 'personal' | 'import';

export interface MemorySearchHit {
  id: string;
  content: string;
  peerId: string;
}

export interface MemoryRememberResult {
  id: string | null;
  session: string;
}

export interface MemoryRememberEntriesResult extends MemoryRememberResult {
  count: number;
}

export interface MemoryListedMessage {
  id: string;
  title: string;
  createdAt: string;
  peerId?: string;
}

export interface MemoryMessage {
  id: string;
  content: string;
  createdAt: string;
}

export interface MemoryBackendStatus {
  configured: boolean;
  workspace: string;
  injectContext: boolean;
  engine?: MemoryBackendEngine;
  /** 给设置页/健康检查展示的可读结论，例如「内置轻量记忆引擎 · 在线」。 */
  message?: string;
}

export interface MemoryBackendCheck {
  ok: true;
  workspace: string;
  engine?: MemoryBackendEngine;
  entries?: number;
  message?: string;
}

/**
 * 与 HonchoMemory 现有公开读写方法逐项对齐的长期记忆后端。
 * 现有调用方继续使用 HonchoMemory；新后端可无侵入替换。
 */
export interface MemoryBackend {
  readonly injectContext?: boolean;
  status(teamId: string): MemoryBackendStatus;
  search(teamId: string, query: string, limit?: number, scope?: MemoryScopeKey): Promise<MemorySearchHit[]>;
  remember(teamId: string, author: string, content: string, scope?: MemoryScopeKey): Promise<MemoryRememberResult>;
  rememberEntries(
    teamId: string,
    author: string,
    contents: readonly string[],
    scope?: MemoryScopeKey,
    fileName?: string,
  ): Promise<MemoryRememberEntriesResult>;
  rememberRecords(scope: MemoryScopeKey, author: string, records: readonly MemoryRecord[]): Promise<void>;
  indexImport(
    scope: MemoryScopeKey,
    key: string,
    revision: string,
    offset: number,
    contents: string[],
    title: string,
  ): Promise<void>;
  removeImportRevision(teamId: string, key: string, revision: string): Promise<void>;
  projectReferences(scope: MemoryScopeKey, query: string): Promise<string[]>;
  listMessages(
    scope: MemoryScopeKey,
    page: number,
    query?: string,
    peerIds?: readonly string[],
  ): Promise<{ items: MemoryListedMessage[]; hasMore: boolean }>;
  getMessage(scope: MemoryScopeKey, id: string): Promise<MemoryMessage>;
  forget(teamId: string, scope: MemoryScopeKey): Promise<{ session: string; deleted: true }>;
  check(teamId: string): Promise<MemoryBackendCheck>;
}

/**
 * 与 HonchoMemory 的 sessionId 完全一致，便于同一份数据在切换后端时
 * 保持作用域键不变；无作用域时是团队级 legacy session。
 */
export function memorySessionId(scope?: MemoryScopeKey): string {
  if (scope && (scope.shared || scope.teamId === COMMON_MEMORY_WORKSPACE)) {
    return `daxe-team-memory-${memoryDigest(`${scope.teamId}|${scope.projectId ?? ''}`)}`;
  }
  return scope
    ? `daxe-memory-${memoryDigest(`${scope.teamId}|${scope.userId}|${scope.projectId ?? ''}`)}`
    : 'daxe-shared-memory';
}

/** memory_entries 的规范作用域类型与 ID；可见性隔离始终以 team_id + session_key 为准。 */
export function memoryScopeIdentity(
  teamId: string,
  scope?: MemoryScopeKey,
): { scopeType: Exclude<MemoryScopeType, 'import'>; scopeId: string } {
  if (!scope) return { scopeType: 'team', scopeId: teamId };
  if (scope.projectId) return { scopeType: 'project', scopeId: scope.projectId };
  if (scope.shared || scope.teamId === COMMON_MEMORY_WORKSPACE) return { scopeType: 'team', scopeId: scope.teamId };
  return { scopeType: 'personal', scopeId: scope.userId };
}
