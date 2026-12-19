/**
 * Issue 评论 + @提及 + 订阅 + 未读 Inbox（TAN-9833）。
 *
 * - POST /api/issues/:id/comments：解析 `@name`，写 comment_mentions，给被提及者与订阅者入 Inbox；
 * - PATCH /api/comments/:id：编辑正文并设置 editedAt（保留首次 created_at）；
 * - GET/POST/DELETE /api/issues/:id/subscription：订阅开关；
 * - GET /api/inbox?unread=1、POST /api/inbox/:id/read、POST /api/inbox/read-all。
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';
import { recordChange } from '../changes/ledger.ts';
import {
  createNotification,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from '../notifications/store.ts';

const CommentSchema = z
  .object({
    body: z.string().trim().min(1).max(20_000),
    parentId: z.string().trim().min(1).max(128).nullable().optional(),
    authorType: z.enum(['user', 'agent']).optional(),
    authorId: z.string().trim().min(1).max(128).optional(),
    /** UX03：客户端每次提交生成一次；超时/双击按同一 key 查回执，不新建第二条。 */
    clientKey: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

const EditSchema = z
  .object({
    body: z.string().trim().min(1).max(20_000),
    /** AND-6：可选乐观锁；提供时旧版本返回 409 与最新版本。 */
    version: z.number().int().min(1).optional(),
  })
  .strict();

const RECEIPT_PENDING_TTL_MS = 60_000;
const RECEIPT_DONE_TTL_MS = 24 * 60 * 60_000;

type ReceiptStart =
  | { kind: 'first' }
  | { kind: 'pending' }
  | { kind: 'done'; status: number; body: string };

function receiptKey(authorId: string, issueId: string, clientKey: string): string {
  return `comment:${authorId}:${issueId}:${clientKey}`;
}

/** 复用既有 idempotency_keys 表，避免为评论再建一套去重存储。 */
function beginReceipt(db: DbHandle, key: string): ReceiptStart {
  const insert = (): boolean => {
    try {
      db.sqlite
        .prepare(
          'insert into idempotency_keys (key, method, path, status, body, created_at) values (?, ?, ?, 0, NULL, ?)',
        )
        .run(key, 'POST', '/api/comments', new Date().toISOString());
      return true;
    } catch {
      return false;
    }
  };
  if (insert()) return { kind: 'first' };
  const row = db.sqlite
    .prepare('select status, body, created_at as createdAt from idempotency_keys where key = ?')
    .get(key) as { status: number; body: string | null; createdAt: string } | undefined;
  if (!row) return insert() ? { kind: 'first' } : { kind: 'pending' };
  const age = Date.now() - Date.parse(row.createdAt);
  if (row.status === 0) {
    if (Number.isFinite(age) && age > RECEIPT_PENDING_TTL_MS) {
      db.sqlite.prepare('delete from idempotency_keys where key = ?').run(key);
      return insert() ? { kind: 'first' } : { kind: 'pending' };
    }
    return { kind: 'pending' };
  }
  if (Number.isFinite(age) && age > RECEIPT_DONE_TTL_MS) {
    db.sqlite.prepare('delete from idempotency_keys where key = ?').run(key);
    return insert() ? { kind: 'first' } : { kind: 'pending' };
  }
  return { kind: 'done', status: row.status, body: row.body ?? '' };
}

function failReceipt(db: DbHandle, key: string): void {
  db.sqlite.prepare('delete from idempotency_keys where key = ?').run(key);
}

function completeReceipt(db: DbHandle, key: string, body: string): void {
  db.sqlite.prepare('update idempotency_keys set status = 201, body = ? where key = ?').run(body, key);
}

export interface CommentRoutesDeps {
  db: () => DbHandle;
  /** M7 JWT：从 Authorization: Bearer 解析当前用户（伪造 x-daex-user/query 一律 401）。 */
  auth?: () => { me(token: string): { user: { id: string } } };
}

function fail(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof z.ZodError) {
    return reply.status(400).send({
      error: { code: 'VALIDATION_ERROR', message: error.issues.map((i) => i.message).join('; ') },
    });
  }
  throw error;
}

function currentUser(
  request: { headers: Record<string, unknown>; query?: unknown },
  deps: CommentRoutesDeps,
): string | null {
  const header = request.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ') && deps.auth) {
    try {
      return deps.auth().me(header.slice(7).trim()).user.id;
    } catch {
      return null;
    }
  }
  // 旧的真实用户头 / query 现在一律不可信：带它们但没有 JWT → 401。
  const forged = request.headers['x-daex-user'] ?? (request.query as { userId?: string } | undefined)?.userId;
  if (typeof forged === 'string' && forged.trim()) return null;
  return null;
}

function isForged(request: { headers: Record<string, unknown>; query?: unknown }): boolean {
  const forged = request.headers['x-daex-user'] ?? (request.query as { userId?: string } | undefined)?.userId;
  return typeof forged === 'string' && forged.trim() !== '';
}

const SUBSCRIPTION_PAGE_LIMIT = 100;

function encodeSubscriptionCursor(createdAt: string, issueId: string): string {
  return Buffer.from(JSON.stringify([createdAt, issueId]), 'utf8').toString('base64url');
}

function decodeSubscriptionCursor(cursor: string): [string, string] | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      parsed.every((item) => typeof item === 'string')
    ) {
      return [parsed[0] as string, parsed[1] as string];
    }
  } catch {
    // 落到统一 400
  }
  return null;
}

function mentionsIn(body: string): string[] {
  const names = new Set<string>();
  for (const match of body.matchAll(/@([A-Za-z0-9._-]+)/g)) {
    if (match[1]) names.add(match[1]);
  }
  return [...names];
}

function teamOf(db: DbHandle, issueId: string): string | null {
  const row = db.sqlite.prepare('select team_id from issues where id = ?').get(issueId) as
    | { team_id: string }
    | undefined;
  return row?.team_id ?? null;
}

interface IssueContext {
  teamId: string;
  projectId: string | null;
}

function issueContext(db: DbHandle, issueId: string): IssueContext | null {
  const row = db.sqlite
    .prepare('select team_id as teamId, project_id as projectId from issues where id = ?')
    .get(issueId) as IssueContext | undefined;
  return row ?? null;
}

/** AND-6：登录用户必须是事项所属团队成员；本地 token 模式（无 JWT）保持原行为。 */
function isTeamMember(db: DbHandle, teamId: string, userId: string): boolean {
  return Boolean(
    db.sqlite.prepare('select 1 from memberships where team_id = ? and user_id = ?').get(teamId, userId),
  );
}

function addInbox(
  db: DbHandle,
  input: {
    userId: string;
    teamId: string;
    issueId: string;
    commentId: string;
    kind: string;
    actorType: string;
    actorId: string;
  },
): void {
  createNotification(db, {
    userId: input.userId,
    teamId: input.teamId,
    issueId: input.issueId,
    commentId: input.commentId,
    kind: input.kind,
    // 同一评论对同一账号只提醒一次；评论重放由 clientKey 回执先行拦截。
    sourceKey: `${input.kind}:${input.commentId}`,
    targetType: 'comment',
    targetId: input.commentId,
    actorType: input.actorType,
    actorId: input.actorId,
  });
}

/** 解析 @name → users.id；找不到的忽略（评论仍成功）。 */
function resolveMentions(db: DbHandle, names: string[]): string[] {
  const ids: string[] = [];
  const byName = db.sqlite.prepare('select id from users where name = ? or email = ? limit 1');
  for (const name of names) {
    const row = byName.get(name, name) as { id: string } | undefined;
    if (row) ids.push(row.id);
  }
  return ids;
}

function viewComment(db: DbHandle, id: string): Record<string, unknown> | undefined {
  const row = db.sqlite
    .prepare(
      `select c.id, c.issue_id as issueId, c.author_type as authorType, c.author_id as authorId,
              coalesce(u.name, ag.name, c.author_id) as authorName,
              c.body, c.parent_id as parentId, c.edited_at as editedAt,
              c.deleted_at as deletedAt, c.deleted_by as deletedBy,
              c.created_at as createdAt, c.updated_at as updatedAt, c.version
       from comments c
       left join users u on c.author_type = 'user' and u.id = c.author_id
       left join agents ag on c.author_type = 'agent' and ag.id = c.author_id
       where c.id = ?`,
    )
    .get(id) as Record<string, unknown> | undefined;
  if (!row) return undefined;
  const mentions = db.sqlite
    .prepare('select user_id as userId from comment_mentions where comment_id = ?')
    .all(id) as Array<{ userId: string }>;
  return { ...row, mentions: mentions.map((item) => item.userId) };
}

function notify(
  db: DbHandle,
  issueId: string,
  commentId: string,
  authorId: string,
  authorType: string,
  body: string,
  parentId: string | null,
): void {
  const teamId = teamOf(db, issueId);
  if (!teamId) return;
  const mentioned = new Set(resolveMentions(db, mentionsIn(body)));
  const parentAuthor = parentId
    ? db.sqlite
        .prepare('select author_type as authorType, author_id as authorId from comments where id = ?')
        .get(parentId) as { authorType: string; authorId: string } | undefined
    : undefined;
  const notified = new Set<string>();
  // 作者自动订阅，后续评论通知作者以外的订阅者。
  db.sqlite
    .prepare('insert or ignore into issue_subscriptions (issue_id, user_id, created_at) values (?, ?, ?)')
    .run(issueId, authorId, new Date().toISOString());
  for (const userId of mentioned) {
    db.sqlite
      .prepare('insert into comment_mentions (id, comment_id, issue_id, user_id, created_at) values (?, ?, ?, ?, ?)')
      .run(randomUUID(), commentId, issueId, userId, new Date().toISOString());
    addInbox(db, { userId, teamId, issueId, commentId, kind: 'mention', actorType: authorType, actorId: authorId });
    notified.add(userId);
  }
  // 回复优先于普通订阅通知：回复作者收到 reply，而不是泛化的 comment。
  if (
    parentAuthor?.authorType === 'user' &&
    parentAuthor.authorId !== authorId &&
    !notified.has(parentAuthor.authorId)
  ) {
    addInbox(db, {
      userId: parentAuthor.authorId,
      teamId,
      issueId,
      commentId,
      kind: 'reply',
      actorType: authorType,
      actorId: authorId,
    });
    notified.add(parentAuthor.authorId);
  }
  const subscribers = db.sqlite
    .prepare('select user_id as userId from issue_subscriptions where issue_id = ?')
    .all(issueId) as Array<{ userId: string }>;
  for (const { userId } of subscribers) {
    if (userId === authorId || notified.has(userId)) continue;
    addInbox(db, { userId, teamId, issueId, commentId, kind: 'comment', actorType: authorType, actorId: authorId });
    notified.add(userId);
  }
}

function ensureTeamAutoSubscriptions(db: DbHandle, userId: string, issueId?: string): void {
  db.sqlite.exec(`CREATE TABLE IF NOT EXISTS issue_unsubscriptions (
    issue_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (issue_id, user_id)
  )`);
  const now = new Date().toISOString();
  if (issueId) {
    db.sqlite.prepare(
      `INSERT OR IGNORE INTO issue_subscriptions (issue_id, user_id, created_at)
       SELECT i.id, ?, COALESCE(i.created_at, ?)
         FROM issues i
         JOIN memberships tm ON tm.team_id = i.team_id AND tm.user_id = ?
         LEFT JOIN issue_unsubscriptions u ON u.issue_id = i.id AND u.user_id = ?
        WHERE i.id = ? AND i.archived_at IS NULL AND u.issue_id IS NULL`,
    ).run(userId, now, userId, userId, issueId);
    return;
  }
  db.sqlite.prepare(
    `INSERT OR IGNORE INTO issue_subscriptions (issue_id, user_id, created_at)
     SELECT i.id, ?, COALESCE(i.created_at, ?)
       FROM issues i
       JOIN memberships tm ON tm.team_id = i.team_id AND tm.user_id = ?
       LEFT JOIN issue_unsubscriptions u ON u.issue_id = i.id AND u.user_id = ?
      WHERE i.archived_at IS NULL AND u.issue_id IS NULL`,
  ).run(userId, now, userId, userId);
}

export function registerCommentRoutes(app: FastifyInstance, deps: CommentRoutesDeps): void {
  /**
   * TAN-11009：「我的事项 → 已订阅」数据源。仅返回当前认证用户自己的订阅，
   * 按订阅时间倒序游标分页；归档 issue 不进入列表。浏览器客户端逐页翻到 nextCursor 为空。
   */
  app.get('/api/issue-subscriptions', async (request, reply) => {
    const userId = currentUser(request, deps);
    if (!userId) return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: '需要登录' } });
    ensureTeamAutoSubscriptions(deps.db(), userId);
    const query = request.query as { limit?: string; cursor?: string };
    const limit = Number(query.limit ?? SUBSCRIPTION_PAGE_LIMIT);
    if (!Number.isInteger(limit) || limit < 1 || limit > SUBSCRIPTION_PAGE_LIMIT) {
      return reply.status(400).send({
        error: { code: 'VALIDATION_ERROR', message: `limit 必须在 1..${SUBSCRIPTION_PAGE_LIMIT}` },
      });
    }
    const params: unknown[] = [userId];
    let cursorFilter = '';
    if (query.cursor) {
      const decoded = decodeSubscriptionCursor(query.cursor);
      if (!decoded) {
        return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: 'cursor 无效' } });
      }
      cursorFilter = ' AND (s.created_at < ? OR (s.created_at = ? AND s.issue_id < ?))';
      params.push(decoded[0], decoded[0], decoded[1]);
    }
    params.push(limit + 1);
    const rows = deps
      .db()
      .sqlite.prepare(
        `SELECT s.issue_id AS issueId, s.created_at AS createdAt
           FROM issue_subscriptions s JOIN issues i ON i.id = s.issue_id
          WHERE s.user_id = ? AND i.archived_at IS NULL${cursorFilter}
          ORDER BY s.created_at DESC, s.issue_id DESC LIMIT ?`,
      )
      .all(...params) as Array<{ issueId: string; createdAt: string }>;
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page.at(-1);
    return reply.send({
      issueIds: page.map((row) => row.issueId),
      nextCursor: hasMore && last ? encodeSubscriptionCursor(last.createdAt, last.issueId) : null,
    });
  });

  app.get<{ Params: { id: string } }>('/api/issues/:id/comments', async (request, reply) => {
    const db = deps.db();
    const context = issueContext(db, request.params.id);
    if (!context) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'issue 不存在' } });
    const userId = currentUser(request, deps);
    if (!userId && isForged(request)) {
      return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: '需要登录' } });
    }
    if (userId && !isTeamMember(db, context.teamId, userId)) {
      return reply.status(403).send({ error: { code: 'FORBIDDEN', message: '无权读取该事项评论' } });
    }
    const rows = db.sqlite
      .prepare(
        'select id from comments where issue_id = ? and deleted_at is null order by created_at asc limit 500',
      )
      .all(request.params.id) as Array<{ id: string }>;
    return reply.send({ items: rows.map((row) => viewComment(db, row.id)).filter(Boolean) });
  });

  app.post<{ Params: { id: string } }>('/api/issues/:id/comments', async (request, reply) => {
    try {
      const input = CommentSchema.parse(request.body ?? {});
      const db = deps.db();
      const context = issueContext(db, request.params.id);
      if (!context) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'issue 不存在' } });
      const userId = currentUser(request, deps);
      if (!userId && isForged(request)) {
        return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: '需要登录' } });
      }
      if (userId && !isTeamMember(db, context.teamId, userId)) {
        return reply.status(403).send({ error: { code: 'FORBIDDEN', message: '无权在该事项发表评论' } });
      }
      // 登录用户的作者身份只认 JWT，不接受客户端自带的 authorId/authorType。
      if (userId && input.authorId && input.authorId !== userId) {
        return reply.status(403).send({ error: { code: 'FORBIDDEN', message: '不能以他人身份发表评论' } });
      }
      if (userId && input.authorType && input.authorType !== 'user') {
        return reply.status(403).send({ error: { code: 'FORBIDDEN', message: '不能以智能体身份发表评论' } });
      }
      if (input.parentId) {
        const parent = db.sqlite
          .prepare(
            'select issue_id as issueId, parent_id as parentId, deleted_at as deletedAt from comments where id = ?',
          )
          .get(input.parentId) as
          | { issueId: string; parentId: string | null; deletedAt: string | null }
          | undefined;
        if (!parent || parent.issueId !== request.params.id || parent.deletedAt) {
          return reply.status(400).send({
            error: { code: 'VALIDATION_ERROR', message: '回复目标必须属于当前事项' },
          });
        }
        if (parent.parentId) {
          return reply.status(400).send({
            error: { code: 'VALIDATION_ERROR', message: '回复只支持单层' },
          });
        }
      }
      const authorId = input.authorId ?? userId ?? 'local-user';
      const authorType = input.authorType ?? 'user';
      let key: string | null = null;
      if (input.clientKey) {
        key = receiptKey(authorId, request.params.id, input.clientKey);
        const started = beginReceipt(db, key);
        if (started.kind === 'pending') {
          return reply.status(409).send({
            error: { code: 'IDEMPOTENT_IN_PROGRESS', message: '同一评论正在处理中，请稍后刷新' },
          });
        }
        if (started.kind === 'done') {
          reply.header('x-daex-comment-replay', '1');
          return reply.status(started.status).send(JSON.parse(started.body));
        }
      }
      try {
        // 评论、通知与回执同事务：崩溃回滚后同 key 重试不会留下第二条评论。
        const view = db.sqlite
          .transaction(() => {
            const id = randomUUID();
            db.sqlite
              .prepare(
                `insert into comments (id, issue_id, author_type, author_id, body, parent_id)
                 values (?, ?, ?, ?, ?, ?)`,
              )
              .run(id, request.params.id, authorType, authorId, input.body, input.parentId ?? null);
            recordChange(db.sqlite, {
              entityType: 'comment',
              entityId: id,
              action: 'created',
              version: 1,
              teamId: context.teamId,
              projectId: context.projectId,
              actorType: authorType,
              actorId: authorId,
              changes: [{ field: 'body', from: null, to: input.body.slice(0, 200) }],
              metadata: { issueId: request.params.id, parentId: input.parentId ?? null },
            });
            notify(db, request.params.id, id, authorId, authorType, input.body, input.parentId ?? null);
            const created = viewComment(db, id);
            if (key) completeReceipt(db, key, JSON.stringify(created));
            return created;
          })
          .immediate();
        return reply.status(201).send(view);
      } catch (error) {
        if (key) failReceipt(db, key);
        throw error;
      }
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** UX03：超时后先查同一 clientKey 的回执，确认结果再决定是否重试。 */
  app.get<{ Params: { id: string }; Querystring: { clientKey?: string } }>(
    '/api/issues/:id/comments/receipt',
    async (request, reply) => {
      const db = deps.db();
      const userId = currentUser(request, deps);
      if (!userId) {
        return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: '需要登录' } });
      }
      const clientKey = request.query.clientKey;
      if (!clientKey || !/^[A-Za-z0-9._-]{1,128}$/.test(clientKey)) {
        return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: 'clientKey 无效' } });
      }
      const row = db.sqlite
        .prepare('select status, body, created_at as createdAt from idempotency_keys where key = ?')
        .get(receiptKey(userId, request.params.id, clientKey)) as
        | { status: number; body: string | null; createdAt: string }
        | undefined;
      const age = row ? Date.now() - Date.parse(row.createdAt) : Number.POSITIVE_INFINITY;
      if (!row || row.status === 0 || !row.body || !Number.isFinite(age) || age > RECEIPT_DONE_TTL_MS) {
        return reply.status(202).send({ pending: true });
      }
      return reply.send(JSON.parse(row.body));
    },
  );

  app.patch<{ Params: { id: string } }>('/api/comments/:id', async (request, reply) => {
    try {
      const input = EditSchema.parse(request.body ?? {});
      const db = deps.db();
      const row = db.sqlite
        .prepare(
          `select id, issue_id as issueId, author_id as authorId, deleted_at as deletedAt,
                  version, body
             from comments where id = ?`,
        )
        .get(request.params.id) as
        | { id: string; issueId: string; authorId: string; deletedAt: string | null; version: number; body: string }
        | undefined;
      if (!row || row.deletedAt) {
        return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '评论不存在' } });
      }
      const userId = currentUser(request, deps);
      if (!userId && isForged(request)) {
        return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: '需要登录' } });
      }
      if (userId && userId !== row.authorId) {
        return reply.status(403).send({ error: { code: 'FORBIDDEN', message: '只能编辑自己的评论' } });
      }
      // 无 JWT 的本机模式只允许改本机匿名评论，不能改已登录用户的评论。
      if (!userId && row.authorId !== 'local-user') {
        return reply.status(403).send({ error: { code: 'FORBIDDEN', message: '只能编辑自己的评论' } });
      }
      const context = issueContext(db, row.issueId);
      if (userId && context && !isTeamMember(db, context.teamId, userId)) {
        return reply.status(403).send({ error: { code: 'FORBIDDEN', message: '无权修改该评论' } });
      }
      if (input.version !== undefined && input.version !== row.version) {
        return reply.status(409).send({
          error: {
            code: 'CONFLICT',
            message: '版本冲突：请基于最新评论重试',
            details: {
              latestVersion: row.version,
              latest: viewComment(db, row.id),
            },
          },
        });
      }
      const updated = db.sqlite
        .transaction(() => {
          const now = new Date().toISOString();
          db.sqlite
            .prepare(
              'update comments set body = ?, edited_at = ?, updated_at = ?, version = version + 1 where id = ?',
            )
            .run(input.body, now, now, row.id);
          recordChange(db.sqlite, {
            entityType: 'comment',
            entityId: row.id,
            action: 'updated',
            version: row.version + 1,
            teamId: context?.teamId ?? '',
            projectId: context?.projectId ?? null,
            actorType: 'user',
            actorId: userId ?? row.authorId,
            changes: [{ field: 'body', from: row.body, to: input.body }],
            metadata: { issueId: row.issueId },
          });
          return viewComment(db, row.id);
        })();
      return reply.send(updated);
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** AND-6：评论软删除；正文与版本保留，列表和详情不再返回。 */
  app.delete<{ Params: { id: string } }>('/api/comments/:id', async (request, reply) => {
    try {
      const db = deps.db();
      const row = db.sqlite
        .prepare(
          `select id, issue_id as issueId, author_id as authorId, deleted_at as deletedAt, version
             from comments where id = ?`,
        )
        .get(request.params.id) as
        | { id: string; issueId: string; authorId: string; deletedAt: string | null; version: number }
        | undefined;
      if (!row || row.deletedAt) {
        return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '评论不存在' } });
      }
      const userId = currentUser(request, deps);
      if (!userId && isForged(request)) {
        return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: '需要登录' } });
      }
      if (userId && userId !== row.authorId) {
        return reply.status(403).send({ error: { code: 'FORBIDDEN', message: '只能删除自己的评论' } });
      }
      if (!userId && row.authorId !== 'local-user') {
        return reply.status(403).send({ error: { code: 'FORBIDDEN', message: '只能删除自己的评论' } });
      }
      const context = issueContext(db, row.issueId);
      if (userId && context && !isTeamMember(db, context.teamId, userId)) {
        return reply.status(403).send({ error: { code: 'FORBIDDEN', message: '无权删除该评论' } });
      }
      db.sqlite
        .transaction(() => {
          const now = new Date().toISOString();
          db.sqlite
            .prepare(
              `update comments set deleted_at = ?, deleted_by = ?, updated_at = ?, version = version + 1
                where id = ?`,
            )
            .run(now, userId ?? row.authorId, now, row.id);
          recordChange(db.sqlite, {
            entityType: 'comment',
            entityId: row.id,
            action: 'deleted',
            version: row.version + 1,
            teamId: context?.teamId ?? '',
            projectId: context?.projectId ?? null,
            actorType: 'user',
            actorId: userId ?? row.authorId,
            changes: [{ field: 'deleted', from: false, to: true }],
            metadata: { issueId: row.issueId },
          });
        })();
      return reply.status(204).send();
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>('/api/issues/:id/subscription', async (request, reply) => {
    const db = deps.db();
    const userId = currentUser(request, deps);
    if (!userId) return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: '需要登录' } });
    ensureTeamAutoSubscriptions(db, userId, request.params.id);
    const row = db.sqlite
      .prepare('select 1 as ok from issue_subscriptions where issue_id = ? and user_id = ?')
      .get(request.params.id, userId);
    return reply.send({ subscribed: Boolean(row) });
  });

  app.post<{ Params: { id: string } }>('/api/issues/:id/subscription', async (request, reply) => {
    const db = deps.db();
    const userId = currentUser(request, deps);
    if (!userId) return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: '需要登录' } });
    const exists = db.sqlite.prepare('select 1 from issues where id = ?').get(request.params.id);
    if (!exists) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'issue 不存在' } });
    ensureTeamAutoSubscriptions(db, userId, request.params.id);
    db.sqlite
      .prepare('delete from issue_unsubscriptions where issue_id = ? and user_id = ?')
      .run(request.params.id, userId);
    // 与浏览器一致：POST 带空 JSON 对象；insert or ignore 让重复订阅成为可预测的 201。
    db.sqlite
      .prepare('insert or ignore into issue_subscriptions (issue_id, user_id, created_at) values (?, ?, ?)')
      .run(request.params.id, userId, new Date().toISOString());
    return reply.status(201).send({ subscribed: true });
  });

  app.delete<{ Params: { id: string } }>('/api/issues/:id/subscription', async (request, reply) => {
    const db = deps.db();
    const userId = currentUser(request, deps);
    if (!userId) return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: '需要登录' } });
    ensureTeamAutoSubscriptions(db, userId, request.params.id);
    db.sqlite
      .prepare('delete from issue_subscriptions where issue_id = ? and user_id = ?')
      .run(request.params.id, userId);
    db.sqlite
      .prepare('insert or ignore into issue_unsubscriptions (issue_id, user_id, created_at) values (?, ?, ?)')
      .run(request.params.id, userId, new Date().toISOString());
    return reply.status(204).send();
  });

  app.get('/api/inbox', async (request, reply) => {
    const db = deps.db();
    const query = request.query as { unread?: string; limit?: string };
    const userId = currentUser(request, deps);
    if (!userId) return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: '需要登录' } });
    const limit = Math.min(Math.max(Number(query.limit ?? 50), 1), 200);
    for (const col of ['title TEXT', 'body TEXT']) {
      try {
        db.sqlite.exec(`ALTER TABLE inbox_items ADD COLUMN ${col}`);
      } catch {
        // 列已存在时忽略
      }
    }
    const officialOrigin = (process.env['DAEX_OFFICIAL_AUTH_ORIGIN']?.trim()
      || (process.env['ELECTRON_RUN_AS_NODE'] === '1' ? 'https://www.daxe.online' : ''))
      .replace(/\/+$/, '');
    if (officialOrigin && process.env['NODE_ENV'] !== 'test') {
      try {
        const localUser = db.sqlite.prepare('SELECT email FROM users WHERE id = ?').get(userId) as { email?: string } | undefined;
        if (localUser?.email) {
          const resp = await fetch(
            `${officialOrigin}/api/auth/admin-messages?email=${encodeURIComponent(localUser.email)}`,
            { signal: AbortSignal.timeout(2500) },
          );
          if (resp.ok) {
            const payload = (await resp.json()) as {
              items?: Array<{ id: string; title: string; body: string; createdAt: string }>;
            };
            for (const msg of payload.items ?? []) {
              if (msg?.id && msg?.title && msg?.body) {
                createNotification(db, {
                  id: `${msg.id}:${userId}`,
                  userId,
                  teamId: '',
                  kind: 'admin',
                  // 官网消息 id 是稳定来源；重复同步不重复提醒。
                  sourceKey: `admin:${msg.id}`,
                  targetType: 'none',
                  title: msg.title,
                  body: msg.body,
                  createdAt: msg.createdAt || new Date().toISOString(),
                });
              }
            }
          }
        }
      } catch {
        // 离线或官网不可达时忽略，保留本地收件箱
      }
    }
    const result = listNotifications(db, userId, {
      limit,
      unreadOnly: query.unread === '1',
    });
    return reply.send({
      items: result.items,
      unread: result.cursor.unreadCount,
      lastReadSeq: result.cursor.lastReadSeq,
      latestSeq: result.cursor.latestSeq,
    });
  });

  app.post<{ Params: { id: string } }>('/api/inbox/:id/read', async (request, reply) => {
    const db = deps.db();
    const userId = currentUser(request, deps);
    if (!userId) return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: '需要登录' } });
    const result = markNotificationRead(db, userId, request.params.id);
    if (!result.found) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '消息不存在' } });
    return reply.send({ ok: true, ...result.cursor });
  });

  app.post('/api/inbox/read-all', async (request, reply) => {
    const db = deps.db();
    const userId = currentUser(request, deps);
    if (!userId) return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: '需要登录' } });
    const result = markAllNotificationsRead(db, userId);
    return reply.send({ ok: true, changed: result.changed, ...result.cursor });
  });
}
