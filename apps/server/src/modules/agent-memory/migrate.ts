import { Honcho } from '@honcho-ai/sdk';
import type { DbHandle } from '../../db/client.ts';
import { redactSecrets } from '../secrets/crypto.ts';
import { memoryDigest, memorySessionId, personalMemoryWorkspace } from './backend.ts';
import type { MemoryEngineConfigStore } from './engine-config.ts';
import { buildMemoryFtsText } from './memory-text.ts';
import { installMemoryTables } from './sqlite-memory.ts';

/**
 * TAN-11226：旧 Honcho → 内置 SQLite 记忆引擎的幂等迁移。
 *
 * 源端用最小接口隔离（真实实现走 Honcho SDK，单测可注入 mock），
 * 目标端直接写 memory_entries + memory_fts（rowid 对齐）。
 */

export interface HonchoSourceSession {
  id: string;
  metadata?: Record<string, unknown>;
}

export interface HonchoSourceMessage {
  id?: string;
  content: string;
  createdAt?: string;
  peerId?: string;
  metadata?: Record<string, unknown>;
}

export interface HonchoMigrationSource {
  listSessions(): Promise<HonchoSourceSession[]>;
  listMessages(sessionId: string): Promise<HonchoSourceMessage[]>;
}

/** workspaceTeamId 是 Honcho workspace 的派生键：团队 id 或 personalMemoryWorkspace(userId)。 */
export type HonchoMigrationSourceFactory = (workspaceTeamId: string) => HonchoMigrationSource;

export interface HonchoMigrationProgress {
  workspaceTeamId: string;
  sessionsScanned: number;
  sessionsMigrated: number;
  messagesScanned: number;
  messagesMigrated: number;
  duplicatesSkipped: number;
}

export interface HonchoMigrationStats {
  ok: true;
  teamId: string;
  workspacesScanned: number;
  sessionsScanned: number;
  /** 有消息并已落入内置引擎的会话数（重复执行仍可统计到同一批会话）。 */
  sessionsMigrated: number;
  messagesScanned: number;
  /** 本次新写入 memory_entries 的消息数。 */
  messagesMigrated: number;
  /** 因已存在（同一次迁移重跑）而跳过的消息数。 */
  duplicatesSkipped: number;
  /** 无法映射到现有 Daxe 作用域的会话（数据仍保留在团队/个人别名作用域下）。 */
  unmappedSessions: number;
  durationMs: number;
  switchedToBuiltin: boolean;
}

export interface MigrateHonchoToSqliteOptions {
  db: DbHandle;
  teamId: string;
  source: HonchoMigrationSourceFactory;
  batchSize?: number;
  now?: () => Date;
  /** 迁移成功后把持久化引擎配置切回 builtin，并报告 switchedToBuiltin。 */
  configStore?: MemoryEngineConfigStore;
  onProgress?: (progress: HonchoMigrationProgress) => void;
}

interface ScopeTarget {
  scopeType: 'team' | 'project' | 'personal';
  scopeId: string;
  /** 旧 legacy/别名 session 归并到当前规范 scope 时可指定目标 session_key。 */
  sessionKey?: string;
}

interface MigrationWorkspace {
  workspaceTeamId: string;
  kind: 'team' | 'personal';
  ownerUserId: string | null;
  catalog: Map<string, ScopeTarget>;
}

interface EntryRow {
  id: string;
  teamId: string;
  scopeType: 'team' | 'project' | 'personal' | 'import';
  scopeId: string;
  sessionKey: string;
  author: string;
  content: string;
  metadataJson: string;
  createdAt: string;
  searchable: string;
}

function allRows<T>(db: DbHandle, sql: string, ...params: unknown[]): T[] {
  try {
    return db.sqlite.prepare(sql).all(...params) as T[];
  } catch (error) {
    if (/no such table/i.test(String(error))) return [];
    throw error;
  }
}

function teamProjects(db: DbHandle, teamId: string): string[] {
  const rows = allRows<{ id: string }>(
    db,
    `SELECT id FROM projects WHERE team_id = ?
     UNION SELECT project_id AS id FROM project_teams WHERE team_id = ?`,
    teamId,
    teamId,
  );
  return [...new Set(rows.map((row) => row.id).filter(Boolean))];
}

function migrationWorkspaces(db: DbHandle, teamId: string): MigrationWorkspace[] {
  const projectIds = teamProjects(db, teamId);
  const users = new Set<string>(['local-user']);
  for (const row of allRows<{ id: string | null }>(
    db, 'SELECT user_id AS id FROM memberships WHERE team_id = ?', teamId,
  )) if (row.id) users.add(row.id);
  for (const row of allRows<{ id: string | null }>(
    db, 'SELECT owner_user_id AS id FROM agents WHERE team_id = ?', teamId,
  )) if (row.id) users.add(row.id);
  for (const row of allRows<{ id: string | null }>(
    db, 'SELECT user_id AS id FROM agent_memory_connections WHERE team_id = ?', teamId,
  )) if (row.id) users.add(row.id);

  const teamCatalog = new Map<string, ScopeTarget>();
  const teamSharedSession = memorySessionId({ teamId, userId: 'daxe-catalog', shared: true });
  teamCatalog.set(
    teamSharedSession,
    { scopeType: 'team', scopeId: teamId },
  );
  // TAN-11026 之前无作用域的团队级 legacy session。
  teamCatalog.set('daxe-shared-memory', {
    scopeType: 'team',
    scopeId: teamId,
    sessionKey: teamSharedSession,
  });
  for (const projectId of projectIds) {
    teamCatalog.set(
      memorySessionId({ teamId, userId: 'daxe-catalog', projectId, shared: true }),
      { scopeType: 'project', scopeId: projectId },
    );
  }

  const workspaces = new Map<string, MigrationWorkspace>();
  workspaces.set(teamId, {
    workspaceTeamId: teamId,
    kind: 'team',
    ownerUserId: null,
    catalog: teamCatalog,
  });

  // 个人记忆使用独立的 Honcho workspace（personalMemoryWorkspace(userId)），
  // 其中的 session 按 personal/project 作用域同样写入 memory_entries。
  const allProjectIds = allRows<{ id: string }>(db, 'SELECT id FROM projects').map((row) => row.id);
  for (const userId of users) {
    const personalWorkspace = personalMemoryWorkspace(userId);
    if (workspaces.has(personalWorkspace)) continue;
    const catalog = new Map<string, ScopeTarget>();
    catalog.set(
      memorySessionId({ teamId: personalWorkspace, userId }),
      { scopeType: 'personal', scopeId: userId },
    );
    for (const projectId of new Set([...projectIds, ...allProjectIds])) {
      catalog.set(
        memorySessionId({ teamId: personalWorkspace, userId, projectId }),
        { scopeType: 'project', scopeId: projectId },
      );
    }
    workspaces.set(personalWorkspace, {
      workspaceTeamId: personalWorkspace,
      kind: 'personal',
      ownerUserId: userId,
      catalog,
    });
  }
  return [...workspaces.values()];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function messageKey(
  workspaceTeamId: string,
  sessionId: string,
  message: HonchoSourceMessage,
  index: number,
): string {
  const identity = typeof message.id === 'string' && message.id.trim()
    ? message.id.trim()
    : `${message.createdAt ?? ''}|${message.peerId ?? ''}|${message.content ?? ''}|${index}`;
  return `hm_${memoryDigest(`${workspaceTeamId}|${sessionId}|${identity}`)}`;
}

function toEntry(
  workspace: MigrationWorkspace,
  sessionId: string,
  message: HonchoSourceMessage,
  index: number,
  nowIso: string,
): EntryRow | null {
  const content = redactSecrets(typeof message.content === 'string' ? message.content : '');
  if (!content.trim()) return null;
  const rawMetadata = asRecord(message.metadata);
  const scopeSession = typeof rawMetadata['daxeImportScope'] === 'string'
    ? rawMetadata['daxeImportScope']
    : null;
  const target = workspace.catalog.get(scopeSession ?? sessionId);
  const isImport = sessionId.startsWith('import-');
  let scopeType: EntryRow['scopeType'];
  let scopeId: string;
  let sessionKey = target?.sessionKey ?? sessionId;
  if (isImport) {
    scopeType = 'import';
    const importKey = rawMetadata['importKey'];
    scopeId = typeof importKey === 'string' && importKey.trim()
      ? importKey
      : target ? `${target.scopeType}:${target.scopeId}` : sessionId;
  } else if (target) {
    scopeType = target.scopeType;
    scopeId = target.scopeId;
  } else if (workspace.kind === 'personal' && workspace.ownerUserId) {
    // 映射不到具体作用域时仍保留数据：归入该用户的个人记忆别名 session。
    scopeType = 'personal';
    scopeId = workspace.ownerUserId;
    sessionKey = memorySessionId({ teamId: workspace.workspaceTeamId, userId: workspace.ownerUserId });
  } else {
    // 团队里未登记过的旧 session 也按团队别名保留，不丢历史消息。
    scopeType = 'team';
    scopeId = workspace.workspaceTeamId;
    sessionKey = memorySessionId({ teamId: workspace.workspaceTeamId, userId: 'daxe-catalog', shared: true });
  }
  const title = typeof rawMetadata['fileName'] === 'string'
    ? redactSecrets(rawMetadata['fileName'])
    : '';
  const metadata: Record<string, unknown> = {
    ...rawMetadata,
    ...(title ? { fileName: title } : {}),
    migratedFrom: 'honcho',
    honchoSessionId: sessionId,
    ...(typeof message.id === 'string' ? { honchoMessageId: message.id } : {}),
    ...(message.peerId ? { honchoPeerId: message.peerId } : {}),
  };
  const createdAt = typeof message.createdAt === 'string' && message.createdAt.trim()
    ? message.createdAt
    : nowIso;
  return {
    id: messageKey(workspace.workspaceTeamId, sessionId, message, index),
    teamId: workspace.workspaceTeamId,
    scopeType,
    scopeId,
    sessionKey,
    author: message.peerId?.trim() || 'honcho',
    content,
    metadataJson: JSON.stringify(metadata, (_key, value) => value === undefined ? null : value),
    createdAt,
    searchable: title ? `${title}\n${content}` : content,
  };
}

/**
 * 幂等迁移：每条 Honcho 消息按 (workspace, session, message id) 派生稳定主键，
 * 重复执行 INSERT OR IGNORE 只跳过、不重复写 FTS。
 */
export async function migrateHonchoToSqlite(
  options: MigrateHonchoToSqliteOptions,
): Promise<HonchoMigrationStats> {
  const startedAt = Date.now();
  const { db, teamId, source } = options;
  const now = options.now ?? (() => new Date());
  const nowIso = now().toISOString();
  const batchSize = Math.max(1, Math.min(1000, Math.trunc(options.batchSize ?? 100)));
  installMemoryTables(db.sqlite);

  const insertEntry = db.sqlite.prepare(
    `INSERT OR IGNORE INTO memory_entries
       (id, team_id, scope_type, scope_id, session_key, author, content, metadata_json, revision, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  );
  const insertFts = db.sqlite.prepare(
    'INSERT INTO memory_fts (rowid, content, search_text) VALUES (?, ?, ?)',
  );

  const stats: HonchoMigrationStats = {
    ok: true,
    teamId,
    workspacesScanned: 0,
    sessionsScanned: 0,
    sessionsMigrated: 0,
    messagesScanned: 0,
    messagesMigrated: 0,
    duplicatesSkipped: 0,
    unmappedSessions: 0,
    durationMs: 0,
    switchedToBuiltin: false,
  };

  for (const workspace of migrationWorkspaces(db, teamId)) {
    stats.workspacesScanned += 1;
    const sourceForWorkspace = source(workspace.workspaceTeamId);
    const sessions = await sourceForWorkspace.listSessions();
    for (const session of sessions) {
      stats.sessionsScanned += 1;
      const unmapped = !session.id.startsWith('import-') && !workspace.catalog.has(session.id);
      if (unmapped) stats.unmappedSessions += 1;
      const messages = await sourceForWorkspace.listMessages(session.id);
      let sessionHasMessages = false;
      for (let offset = 0; offset < messages.length; offset += batchSize) {
        const batch = messages.slice(offset, offset + batchSize);
        const rows: EntryRow[] = [];
        batch.forEach((message, index) => {
          stats.messagesScanned += 1;
          const row = toEntry(workspace, session.id, message, offset + index, nowIso);
          if (row) {
            rows.push(row);
            sessionHasMessages = true;
          }
        });
        if (!rows.length) continue;
        const apply = db.sqlite.transaction((entries: EntryRow[]) => {
          for (const entry of entries) {
            const info = insertEntry.run(
              entry.id,
              entry.teamId,
              entry.scopeType,
              entry.scopeId,
              entry.sessionKey,
              entry.author,
              entry.content,
              entry.metadataJson,
              entry.createdAt,
              entry.createdAt,
            );
            if (info.changes > 0) {
              insertFts.run(info.lastInsertRowid, entry.content, buildMemoryFtsText(entry.searchable));
              stats.messagesMigrated += 1;
            } else {
              stats.duplicatesSkipped += 1;
            }
          }
        });
        apply(rows);
      }
      if (sessionHasMessages) {
        stats.sessionsMigrated += 1;
      }
      options.onProgress?.({
        workspaceTeamId: workspace.workspaceTeamId,
        sessionsScanned: stats.sessionsScanned,
        sessionsMigrated: stats.sessionsMigrated,
        messagesScanned: stats.messagesScanned,
        messagesMigrated: stats.messagesMigrated,
        duplicatesSkipped: stats.duplicatesSkipped,
      });
    }
  }

  if (options.configStore) {
    options.configStore.update({ backend: 'builtin' });
    stats.switchedToBuiltin = true;
  }
  stats.durationMs = Math.max(0, Date.now() - startedAt);
  return stats;
}

/** 真实 Honcho SDK 迁移源：按 workspaceTeamId 派生 workspace 并分页读取全部 sessions/messages。 */
export function createHonchoSdkSourceFactory(options: {
  baseUrl: string;
  apiKey?: string;
  workspacePrefix: string;
  timeoutMs?: number;
}): HonchoMigrationSourceFactory {
  const timeoutMs = options.timeoutMs ?? 10_000;
  return (workspaceTeamId: string): HonchoMigrationSource => {
    const workspaceId = `${options.workspacePrefix}-${memoryDigest(workspaceTeamId)}`;
    let client: Honcho | undefined;
    const getClient = () => client ??= new Honcho({
      workspaceId,
      baseURL: options.baseUrl,
      ...(options.apiKey ? { apiKey: options.apiKey } : {}),
      timeout: timeoutMs,
      maxRetries: 0,
    });
    return {
      async listSessions() {
        const page = await getClient().sessions({ page: 1, size: 100 });
        const sessions: HonchoSourceSession[] = [];
        for await (const session of page) {
          sessions.push({ id: session.id, ...(session.metadata ? { metadata: session.metadata } : {}) });
        }
        return sessions;
      },
      async listMessages(sessionId: string) {
        const session = await getClient().session(sessionId);
        const page = await session.messages({ page: 1, size: 100 });
        const messages: HonchoSourceMessage[] = [];
        for await (const message of page) {
          messages.push({
            id: message.id,
            content: message.content,
            createdAt: message.createdAt,
            peerId: message.peerId,
            metadata: message.metadata,
          });
        }
        return messages;
      },
    };
  };
}
