import { randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import { notificationBus } from './bus.ts';

/**
 * AND-13：账号级消息中心存储。
 *
 * 设计约束：
 * - 通知落 SQLite（inbox_items），重启后可查；
 * - `(user_id, source_key)` 唯一，重复回执/重复事件不产生第二条提醒；
 * - 列表只返回当前账号仍有权访问的团队通知；无权时整条过滤，不返回标题/正文/目标；
 * - 事项/评论/轮巡通知只保存目标引用和最小 payload，不复制事项标题与评论正文。
 */

export interface CreateNotificationInput {
  userId: string;
  teamId: string;
  kind: string;
  /** 幂等键：同一账号同一来源最多一条通知。 */
  sourceKey: string;
  issueId?: string | null;
  commentId?: string | null;
  projectId?: string | null;
  targetType?: string | null;
  targetId?: string | null;
  actorType?: string | null;
  actorId?: string | null;
  /** 仅系统公告使用；事项/评论/轮巡通知不得写入正文。 */
  title?: string | null;
  body?: string | null;
  payload?: Record<string, unknown> | null;
  createdAt?: string;
  id?: string;
}

export interface CreateNotificationResult {
  created: boolean;
  id: string;
  seq: number;
}

export interface NotificationView {
  id: string;
  seq: number;
  userId: string;
  teamId: string;
  projectId: string | null;
  issueId: string | null;
  commentId: string | null;
  kind: string;
  unread: 0 | 1;
  createdAt: string;
  readAt: string | null;
  title: string | null;
  body: string | null;
  targetType: string;
  targetId: string | null;
  targetAvailable: boolean;
  actorType: string | null;
  actorId: string | null;
  payload: unknown;
}

export interface NotificationCursor {
  lastReadSeq: number;
  latestSeq: number;
  unreadCount: number;
}

export interface ListNotificationsOptions {
  /** 只取 seq 小于 cursor 的旧通知（向前翻页）。 */
  cursor?: number;
  /** 只取 seq 大于 afterSeq 的新通知（断线补齐），按 seq 升序返回。 */
  afterSeq?: number;
  limit?: number;
  unreadOnly?: boolean;
  teamId?: string;
  kind?: string;
}

export interface ListNotificationsResult {
  items: NotificationView[];
  hasMore: boolean;
  nextCursor: number | null;
  cursor: NotificationCursor;
}

export interface ReadNotificationsResult {
  changed: number;
  cursor: NotificationCursor;
}

interface InboxRow {
  id: string;
  userId: string;
  teamId: string;
  issueId: string | null;
  commentId: string | null;
  kind: string;
  unread: number;
  createdAt: string;
  readAt: string | null;
  title: string | null;
  body: string | null;
  seq: number | null;
  projectId: string | null;
  targetType: string | null;
  targetId: string | null;
  actorType: string | null;
  actorId: string | null;
  payload: string | null;
}

const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 50;

/** 账号可见性：系统消息（team_id='')或仍是该团队成员。 */
const VISIBLE_SQL = `(i.team_id = '' OR EXISTS (
  SELECT 1 FROM memberships m WHERE m.team_id = i.team_id AND m.user_id = ?
))`;

function clampLimit(value: number | undefined): number {
  if (!Number.isInteger(value) || !value) return DEFAULT_LIMIT;
  return Math.max(1, Math.min(MAX_LIMIT, value));
}

function toNumber(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

function safeJson(value: string | null): unknown {
  if (!value) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function targetAvailable(db: DbHandle, row: InboxRow): boolean {
  const type = row.targetType ?? 'none';
  if (type === 'none') return true;
  if (!row.issueId) return false;
  const issue = db.sqlite.prepare('SELECT 1 AS ok FROM issues WHERE id = ?').get(row.issueId);
  if (!issue) return false;
  if (type === 'comment' && row.commentId) {
    const comment = db.sqlite
      .prepare('SELECT deleted_at AS deletedAt FROM comments WHERE id = ?')
      .get(row.commentId) as { deletedAt: string | null } | undefined;
    return Boolean(comment && !comment.deletedAt);
  }
  return true;
}

function view(db: DbHandle, row: InboxRow): NotificationView {
  // 通知只携带目标引用；只有管理员公告保留标题/正文。
  const systemMessage = row.kind === 'admin' || row.teamId === '';
  return {
    id: row.id,
    seq: toNumber(row.seq),
    userId: row.userId,
    teamId: row.teamId,
    projectId: row.projectId,
    issueId: row.issueId || null,
    commentId: row.commentId,
    kind: row.kind,
    unread: row.unread === 1 ? 1 : 0,
    createdAt: row.createdAt,
    readAt: row.readAt,
    title: systemMessage ? row.title : null,
    body: systemMessage ? row.body : null,
    targetType: row.targetType ?? (row.issueId ? 'issue' : 'none'),
    targetId: row.targetId ?? (row.issueId || null),
    targetAvailable: targetAvailable(db, row),
    actorType: row.actorType,
    actorId: row.actorId,
    payload: safeJson(row.payload),
  };
}

function cursorOf(db: DbHandle, userId: string): NotificationCursor {
  const cursorRow = db.sqlite
    .prepare('SELECT last_read_seq AS lastReadSeq FROM notification_read_cursors WHERE user_id = ?')
    .get(userId) as { lastReadSeq: number } | undefined;
  const latest = db.sqlite
    .prepare(`SELECT COALESCE(MAX(i.seq), 0) AS latestSeq FROM inbox_items i WHERE i.user_id = ? AND ${VISIBLE_SQL}`)
    .get(userId, userId) as { latestSeq: number } | undefined;
  const unread = db.sqlite
    .prepare(
      `SELECT COUNT(*) AS count FROM inbox_items i
        WHERE i.user_id = ? AND i.unread = 1 AND ${VISIBLE_SQL}`,
    )
    .get(userId, userId) as { count: number } | undefined;
  return {
    lastReadSeq: toNumber(cursorRow?.lastReadSeq),
    latestSeq: toNumber(latest?.latestSeq),
    unreadCount: toNumber(unread?.count),
  };
}

export function notificationCursor(db: DbHandle, userId: string): NotificationCursor {
  return cursorOf(db, userId);
}

export function unreadNotificationCount(db: DbHandle, userId: string): number {
  return cursorOf(db, userId).unreadCount;
}

export const WELCOME_QQ_GROUP = '740138701';

/** 首次注册时发送一条欢迎消息（按 userId 幂等，不会重复发送）。 */
export function sendRegistrationWelcomeNotification(
  db: DbHandle,
  userId: string,
  userName?: string,
): CreateNotificationResult {
  const greeting = userName?.trim() ? `${userName.trim()}，` : '';
  return createNotification(db, {
    userId,
    teamId: '',
    kind: 'admin',
    sourceKey: `welcome:registration:${userId}`,
    targetType: 'none',
    title: '欢迎使用 Daxe！',
    body: `${greeting}欢迎注册并使用 Daxe 多智能体协同工作台！\n\n如在使用过程中遇到问题、需要交流经验或反馈建议，欢迎加入官方交流 QQ 群：${WELCOME_QQ_GROUP}。`,
  });
}

export function createNotification(
  db: DbHandle,
  input: CreateNotificationInput,
): CreateNotificationResult {
  // 不给已删除/不存在的账号积压通知。
  const userExists = db.sqlite.prepare('SELECT 1 AS ok FROM users WHERE id = ?').get(input.userId);
  if (!userExists) return { created: false, id: '', seq: 0 };

  const id = input.id ?? randomUUID();
  const createdAt = input.createdAt ?? new Date().toISOString();
  const issueId = input.issueId ?? '';
  const targetType = input.targetType ?? (issueId ? 'issue' : 'none');
  const targetId = input.targetId ?? (issueId || null);
  const sourceKey = input.sourceKey.slice(0, 300);
  const payload = input.payload ? JSON.stringify(input.payload) : null;
  const result = db.sqlite
    .prepare(
      `INSERT OR IGNORE INTO inbox_items
         (id, user_id, team_id, issue_id, comment_id, kind, unread, created_at, title, body,
          seq, source_key, project_id, target_type, target_id, actor_type, actor_id, payload)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?,
               (SELECT COALESCE(MAX(seq), 0) + 1 FROM inbox_items),
               ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.userId,
      input.teamId,
      issueId,
      input.commentId ?? null,
      input.kind,
      createdAt,
      input.title ?? null,
      input.body ?? null,
      sourceKey,
      input.projectId ?? null,
      targetType,
      targetId,
      input.actorType ?? null,
      input.actorId ?? null,
      payload,
    );

  if (result.changes > 0) {
    const row = db.sqlite
      .prepare('SELECT seq FROM inbox_items WHERE id = ?')
      .get(id) as { seq: number } | undefined;
    const seq = toNumber(row?.seq);
    // 失效事件不带内容，客户端收到后重新按权限查询。
    notificationBus.publish({ userId: input.userId, reason: 'created', seq });
    return { created: true, id, seq };
  }

  const existing = db.sqlite
    .prepare('SELECT id, seq FROM inbox_items WHERE user_id = ? AND source_key = ?')
    .get(input.userId, sourceKey) as { id: string; seq: number } | undefined;
  return { created: false, id: existing?.id ?? id, seq: toNumber(existing?.seq) };
}

export function listNotifications(
  db: DbHandle,
  userId: string,
  options: ListNotificationsOptions = {},
): ListNotificationsResult {
  const limit = clampLimit(options.limit);
  const params: unknown[] = [userId, userId];
  const conditions = ['i.user_id = ?', VISIBLE_SQL];
  if (options.teamId !== undefined) {
    conditions.push('i.team_id = ?');
    params.push(options.teamId);
  }
  if (options.kind) {
    conditions.push('i.kind = ?');
    params.push(options.kind);
  }
  if (options.unreadOnly) conditions.push('i.unread = 1');
  if (options.afterSeq !== undefined) {
    conditions.push('i.seq > ?');
    params.push(options.afterSeq);
  } else if (options.cursor !== undefined) {
    conditions.push('i.seq < ?');
    params.push(options.cursor);
  }
  const ascending = options.afterSeq !== undefined;
  const rows = db.sqlite
    .prepare(
      `SELECT i.id, i.user_id AS userId, i.team_id AS teamId, i.issue_id AS issueId,
              i.comment_id AS commentId, i.kind, i.unread, i.created_at AS createdAt,
              i.read_at AS readAt, i.title, i.body, i.seq, i.project_id AS projectId,
              i.target_type AS targetType, i.target_id AS targetId,
              i.actor_type AS actorType, i.actor_id AS actorId, i.payload
         FROM inbox_items i
        WHERE ${conditions.join(' AND ')}
        ORDER BY i.seq ${ascending ? 'ASC' : 'DESC'}
        LIMIT ?`,
    )
    .all(...params, limit + 1) as InboxRow[];

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page.at(-1);
  return {
    items: page.map((row) => view(db, row)),
    hasMore,
    nextCursor: hasMore && last ? toNumber(last.seq) : null,
    cursor: cursorOf(db, userId),
  };
}

/**
 * 已读游标只前进：最早未读之前的序号视为已读；没有未读时停在账号最大序号。
 * 单条已读允许出现在中间（read_at 仍标记该条），游标不会越过更早的未读。
 */
export function advanceNotificationCursor(db: DbHandle, userId: string): NotificationCursor {
  const nextUnread = db.sqlite
    .prepare(
      `SELECT MIN(i.seq) AS seq FROM inbox_items i
        WHERE i.user_id = ? AND i.unread = 1 AND ${VISIBLE_SQL}`,
    )
    .get(userId, userId) as { seq: number | null } | undefined;
  const latest = db.sqlite
    .prepare(`SELECT COALESCE(MAX(i.seq), 0) AS seq FROM inbox_items i WHERE i.user_id = ? AND ${VISIBLE_SQL}`)
    .get(userId, userId) as { seq: number } | undefined;
  const existing = db.sqlite
    .prepare('SELECT last_read_seq AS seq FROM notification_read_cursors WHERE user_id = ?')
    .get(userId) as { seq: number } | undefined;
  const target = nextUnread?.seq
    ? Math.max(0, toNumber(nextUnread.seq) - 1)
    : toNumber(latest?.seq);
  const lastReadSeq = Math.max(toNumber(existing?.seq), target);
  db.sqlite
    .prepare(
      `INSERT INTO notification_read_cursors (user_id, last_read_seq, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         last_read_seq = excluded.last_read_seq,
         updated_at = excluded.updated_at`,
    )
    .run(userId, lastReadSeq, new Date().toISOString());
  return cursorOf(db, userId);
}

export function markNotificationRead(
  db: DbHandle,
  userId: string,
  id: string,
): { found: boolean; changed: number; cursor: NotificationCursor } {
  const row = db.sqlite
    .prepare(
      `SELECT i.id, i.unread FROM inbox_items i
        WHERE i.id = ? AND i.user_id = ? AND ${VISIBLE_SQL}`,
    )
    .get(id, userId, userId) as { id: string; unread: number } | undefined;
  if (!row) return { found: false, changed: 0, cursor: cursorOf(db, userId) };
  const changed = row.unread === 1
    ? db.sqlite
        .prepare('UPDATE inbox_items SET unread = 0, read_at = ? WHERE id = ? AND user_id = ? AND unread = 1')
        .run(new Date().toISOString(), id, userId).changes
    : 0;
  return { found: true, changed, cursor: advanceNotificationCursor(db, userId) };
}

export function markNotificationsReadUpTo(
  db: DbHandle,
  userId: string,
  upToSeq: number,
): ReadNotificationsResult {
  const changed = db.sqlite
    .prepare(
      `UPDATE inbox_items AS i
          SET unread = 0, read_at = ?
        WHERE i.user_id = ? AND i.unread = 1 AND i.seq <= ? AND ${VISIBLE_SQL}`,
    )
    .run(new Date().toISOString(), userId, upToSeq, userId).changes;
  return { changed, cursor: advanceNotificationCursor(db, userId) };
}

export function markAllNotificationsRead(db: DbHandle, userId: string): ReadNotificationsResult {
  const changed = db.sqlite
    .prepare(
      `UPDATE inbox_items AS i
          SET unread = 0, read_at = ?
        WHERE i.user_id = ? AND i.unread = 1 AND ${VISIBLE_SQL}`,
    )
    .run(new Date().toISOString(), userId, userId).changes;
  return { changed, cursor: advanceNotificationCursor(db, userId) };
}

export interface NotificationReceipt {
  op: string;
  result: string;
  createdAt: string;
}

export function getNotificationReceipt(
  db: DbHandle,
  userId: string,
  receiptId: string,
): NotificationReceipt | null {
  const row = db.sqlite
    .prepare(
      `SELECT op, result, created_at AS createdAt FROM notification_receipts
        WHERE user_id = ? AND receipt_id = ?`,
    )
    .get(userId, receiptId) as NotificationReceipt | undefined;
  return row ?? null;
}

export function saveNotificationReceipt(
  db: DbHandle,
  userId: string,
  receiptId: string,
  op: string,
  result: unknown,
): void {
  db.sqlite
    .prepare(
      `INSERT OR IGNORE INTO notification_receipts (user_id, receipt_id, op, result, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(userId, receiptId, op, JSON.stringify(result), new Date().toISOString());
}
