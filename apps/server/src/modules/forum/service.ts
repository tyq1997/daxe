/**
 * TAN-11118 / F01：论坛数据模型与公开/作者/审核投影。
 *
 * 设计要点：
 * - `forum_topics.status` 只描述公开投影；`review_status` 单独描述审核流。
 *   已发布主题收到新稿时公开投影不变，审核通过后才原子切换 published_revision_id。
 * - 主题/版本的 `version` 是乐观锁；所有写路径按 version 更新，0 行即 409。
 * - 公开查询永远是 status='published' AND deleted_at IS NULL 且读取 published 版本；
 *   作者私有查询只按 author_id 过滤；审核查询只由 moderator 路由调用。
 * - 论坛内容为全局社区数据，不按 team_id 隔离（与事项/团队权限分开授权）。
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import {
  ANNOUNCEMENT_BOARD_SLUG,
  type CreateTopicInput,
  type DecideRevisionInput,
  type ForumAccess,
  type ForumAuthor,
  type ForumBoard,
  type ListOwnTopicsInput,
  type ListPublicTopicsInput,
  type ModerationQueueItem,
  type ModerateTopicInput,
  type OwnTopicDetail,
  type OwnTopicSummary,
  type Page,
  type PublicTopicDetail,
  type PublicTopicSummary,
  type ReviseTopicInput,
  type RevisionStatus,
  type TopicReviewStatus,
  type TopicRevisionView,
  type TopicStatus,
} from './contracts.ts';
import {
  assertCanAnnounce,
  assertCanModerate,
  assertCanAuthor,
  assertPlatformAdmin,
  type ForumIdentity,
} from './access.ts';

interface TopicRow {
  id: string;
  ref: string;
  board_slug: string;
  author_id: string | null;
  author_name: string;
  status: TopicStatus;
  review_status: TopicReviewStatus;
  title: string;
  excerpt: string;
  current_revision_id: string | null;
  published_revision_id: string | null;
  pinned: number;
  locked: number;
  solved: number;
  reply_count: number;
  last_activity_at: string;
  published_at: string | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
  version: number;
  body_md?: string;
  user_name?: string | null;
  cursor_at?: string;
}

interface RevisionRow {
  id: string;
  topic_id: string;
  revision_no: number;
  title: string;
  body_md: string;
  status: RevisionStatus;
  rejection_reason: string | null;
  reviewed_by: string | null;
  submitted_at: string | null;
  reviewed_at: string | null;
  published_at: string | null;
  created_at: string;
  updated_at: string;
  version: number;
}

interface BoardRow {
  slug: string;
  name: string;
  description: string;
  posting_tip: string;
  position: number;
  announce_only: number;
}

interface Cursor {
  p: number;
  at: string;
  ref: string;
}

const PUBLIC_STATUS: TopicStatus = 'published';
const MAX_LIMIT = 50;

function nowIso(now: () => number): string {
  return new Date(now()).toISOString();
}

function clampLimit(value: number | undefined): number {
  if (!Number.isFinite(value ?? NaN)) return 20;
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(value as number)));
}

function excerptOf(body: string): string {
  return body.replace(/\s+/g, ' ').trim().slice(0, 180);
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeCursor(raw: string): Cursor {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<Cursor>;
    if (
      typeof parsed.p !== 'number' ||
      typeof parsed.at !== 'string' ||
      typeof parsed.ref !== 'string'
    ) {
      throw new Error('bad cursor');
    }
    return { p: parsed.p, at: parsed.at, ref: parsed.ref };
  } catch {
    throw appError('VALIDATION_ERROR', '分页游标无效');
  }
}

function authorOf(row: TopicRow): ForumAuthor {
  return {
    name: row.author_name || row.user_name || '已注销用户',
    avatarUrl: null,
  };
}

function toPublicSummary(row: TopicRow): PublicTopicSummary {
  return {
    ref: row.ref,
    boardSlug: row.board_slug,
    title: row.title,
    excerpt: row.excerpt,
    author: authorOf(row),
    pinned: row.pinned === 1,
    solved: row.solved === 1,
    replyCount: row.reply_count,
    publishedAt: row.published_at,
    lastActivityAt: row.last_activity_at,
  };
}

function toRevisionView(row: RevisionRow): TopicRevisionView {
  return {
    id: row.id,
    revisionNo: row.revision_no,
    title: row.title,
    bodyMarkdown: row.body_md,
    status: row.status,
    rejectionReason: row.rejection_reason,
    submittedAt: row.submitted_at,
    reviewedAt: row.reviewed_at,
    publishedAt: row.published_at,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function latestRevision(handle: DbHandle, topicId: string): RevisionRow | null {
  return (
    (handle.sqlite
      .prepare(
        'SELECT * FROM forum_topic_revisions WHERE topic_id = ? ORDER BY revision_no DESC LIMIT 1',
      )
      .get(topicId) as RevisionRow | undefined) ?? null
  );
}

function toOwnSummary(row: TopicRow, latest: RevisionRow | null): OwnTopicSummary {
  const summary = toPublicSummary(row);
  // 作者视图展示当前工作稿标题/摘要；公开投影仍以 topic.title/excerpt（已发布版本）为准。
  if (latest && latest.status !== 'published') {
    summary.title = latest.title;
    summary.excerpt = excerptOf(latest.body_md);
  }
  return {
    ...summary,
    status: row.status,
    reviewStatus: row.review_status,
    version: row.version,
    locked: row.locked === 1,
    latestRevisionId: latest?.id ?? row.current_revision_id,
    latestRevisionStatus: latest?.status ?? null,
    rejectionReason: latest?.rejection_reason ?? null,
    updatedAt: row.updated_at,
  };
}

export class ForumService {
  private readonly handle: DbHandle;
  private readonly now: () => number;

  constructor(handle: DbHandle, options: { now?: () => number } = {}) {
    this.handle = handle;
    this.now = options.now ?? (() => Date.now());
  }

  listBoards(): ForumBoard[] {
    const rows = this.handle.sqlite
      .prepare('SELECT * FROM forum_boards ORDER BY position ASC, slug ASC')
      .all() as BoardRow[];
    return rows.map((row) => ({
      slug: row.slug,
      name: row.name,
      description: row.description,
      postingTip: row.posting_tip,
      position: row.position,
      announceOnly: row.announce_only === 1,
    }));
  }

  board(slug: string): ForumBoard | null {
    const row = this.handle.sqlite
      .prepare('SELECT * FROM forum_boards WHERE slug = ?')
      .get(slug) as BoardRow | undefined;
    if (!row) return null;
    return {
      slug: row.slug,
      name: row.name,
      description: row.description,
      postingTip: row.posting_tip,
      position: row.position,
      announceOnly: row.announce_only === 1,
    };
  }

  listPublicTopics(input: ListPublicTopicsInput = {}): Page<PublicTopicSummary> {
    const limit = clampLimit(input.limit);
    const sort = input.sort ?? 'recent';
    const orderColumn = sort === 'recent' ? 't.published_at' : 't.last_activity_at';
    const where: string[] = [
      't.status = ?',
      't.deleted_at IS NULL',
      't.published_revision_id IS NOT NULL',
    ];
    const params: unknown[] = [PUBLIC_STATUS];
    if (input.board) {
      where.push('t.board_slug = ?');
      params.push(input.board);
    }
    if (sort === 'solved') where.push('t.solved = 1');
    if (input.q?.trim()) {
      const like = `%${escapeLike(input.q.trim())}%`;
      where.push(
        "(t.title LIKE ? ESCAPE '\\' OR t.excerpt LIKE ? ESCAPE '\\' OR r.body_md LIKE ? ESCAPE '\\')",
      );
      params.push(like, like, like);
    }
    if (input.cursor) {
      const cursor = decodeCursor(input.cursor);
      where.push(
        `(t.pinned < ? OR (t.pinned = ? AND (${orderColumn} < ? OR (${orderColumn} = ? AND t.ref < ?))))`,
      );
      params.push(cursor.p, cursor.p, cursor.at, cursor.at, cursor.ref);
    }
    const sql = `
      SELECT t.*, r.body_md AS body_md, u.name AS user_name, ${orderColumn} AS cursor_at
      FROM forum_topics t
      JOIN forum_topic_revisions r ON r.id = t.published_revision_id
      LEFT JOIN users u ON u.id = t.author_id
      WHERE ${where.join(' AND ')}
      ORDER BY t.pinned DESC, ${orderColumn} DESC, t.ref DESC
      LIMIT ?`;
    const rows = this.handle.sqlite.prepare(sql).all(...params, limit + 1) as TopicRow[];
    const pageRows = rows.slice(0, limit);
    const last = pageRows[pageRows.length - 1];
    const nextCursor =
      rows.length > limit && last
        ? encodeCursor({ p: last.pinned, at: last.cursor_at ?? '', ref: last.ref })
        : null;
    return { items: pageRows.map(toPublicSummary), nextCursor };
  }

  getPublicTopic(ref: string): PublicTopicDetail {
    const row = this.handle.sqlite
      .prepare(
        `SELECT t.*, r.body_md AS body_md, u.name AS user_name
         FROM forum_topics t
         JOIN forum_topic_revisions r ON r.id = t.published_revision_id
         LEFT JOIN users u ON u.id = t.author_id
         WHERE t.ref = ? AND t.status = ? AND t.deleted_at IS NULL`,
      )
      .get(ref, PUBLIC_STATUS) as TopicRow | undefined;
    if (!row?.body_md) throw appError('NOT_FOUND', '主题不存在');
    return { ...toPublicSummary(row), bodyMarkdown: row.body_md };
  }

  listOwnTopics(userId: string, input: ListOwnTopicsInput = {}): Page<OwnTopicSummary> {
    const limit = clampLimit(input.limit);
    const where = ['t.author_id = ?'];
    const params: unknown[] = [userId];
    if (!input.includeDeleted) where.push('t.deleted_at IS NULL');
    if (input.status) {
      where.push('t.status = ?');
      params.push(input.status);
    }
    if (input.cursor) {
      const cursor = decodeCursor(input.cursor);
      where.push('(t.updated_at < ? OR (t.updated_at = ? AND t.ref < ?))');
      params.push(cursor.at, cursor.at, cursor.ref);
    }
    const rows = this.handle.sqlite
      .prepare(
        `SELECT t.* FROM forum_topics t
         WHERE ${where.join(' AND ')}
         ORDER BY t.updated_at DESC, t.ref DESC
         LIMIT ?`,
      )
      .all(...params, limit + 1) as TopicRow[];
    const pageRows = rows.slice(0, limit);
    const last = pageRows[pageRows.length - 1];
    return {
      items: pageRows.map((row) => toOwnSummary(row, latestRevision(this.handle, row.id))),
      nextCursor:
        rows.length > limit && last
          ? encodeCursor({ p: 0, at: last.updated_at, ref: last.ref })
          : null,
    };
  }

  getOwnTopic(userId: string, ref: string): OwnTopicDetail {
    const topic = this.topicByRef(ref, { authorId: userId });
    if (!topic) throw appError('NOT_FOUND', '主题不存在');
    return this.ownDetail(topic);
  }

  getModerationTopic(ref: string): OwnTopicDetail {
    const topic = this.topicByRef(ref);
    if (!topic) throw appError('NOT_FOUND', '主题不存在');
    return this.ownDetail(topic);
  }

  createTopic(identity: ForumIdentity, input: CreateTopicInput): OwnTopicDetail {
    const actor = assertCanAuthor(identity);
    const board = this.board(input.boardSlug);
    if (!board) throw appError('NOT_FOUND', '板块不存在');
    assertCanAnnounce(actor, board.announceOnly);

    const title = input.title.trim();
    const body = input.bodyMarkdown.trim();
    this.assertContent(title, body);
    const submit = input.submit !== false;
    const now = nowIso(this.now);
    const id = randomUUID();
    const ref = this.newRef();
    const revisionId = randomUUID();
    const status: RevisionStatus = submit ? 'pending' : 'draft';

    this.handle.sqlite
      .transaction(() => {
        this.handle.sqlite
          .prepare(
            `INSERT INTO forum_topics
               (id, ref, board_slug, author_id, author_name, status, review_status, title, excerpt,
                current_revision_id, last_activity_at, created_at, updated_at, version)
             VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, 1)`,
          )
          .run(
            id,
            ref,
            board.slug,
            actor.id,
            actor.name,
            submit ? 'pending' : 'none',
            title,
            excerptOf(body),
            revisionId,
            now,
            now,
            now,
          );
        this.handle.sqlite
          .prepare(
            `INSERT INTO forum_topic_revisions
               (id, topic_id, revision_no, title, body_md, status, submitted_at, created_at, updated_at, version)
             VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, 1)`,
          )
          .run(revisionId, id, title, body, status, submit ? now : null, now, now);
      })
      .immediate();

    return this.getOwnTopic(actor.id, ref);
  }

  reviseTopic(identity: ForumIdentity, ref: string, input: ReviseTopicInput): OwnTopicDetail {
    const actor = assertCanAuthor(identity);
    const topic = this.topicByRef(ref, { authorId: actor.id });
    if (!topic) throw appError('NOT_FOUND', '主题不存在');
    this.assertTopicBoardAccess(topic, actor);
    if (topic.deleted_at) throw appError('CONFLICT', '主题已删除');
    if (topic.version !== input.version) throw this.conflict('主题已被其他操作更新', topic.version);
    if (topic.review_status === 'pending') throw appError('CONFLICT', '主题正在审核，不能编辑');

    const latest = latestRevision(this.handle, topic.id);
    if (!latest) throw appError('NOT_FOUND', '主题版本不存在');
    const title = (input.title ?? latest.title).trim();
    const body = (input.bodyMarkdown ?? latest.body_md).trim();
    this.assertContent(title, body);
    const submit = input.submit === true;
    const now = nowIso(this.now);

    this.handle.sqlite
      .transaction(() => {
        let revisionId = latest.id;
        if (latest.status === 'draft') {
          this.handle.sqlite
            .prepare(
              `UPDATE forum_topic_revisions
               SET title = ?, body_md = ?, status = ?, submitted_at = ?, updated_at = ?, version = version + 1
               WHERE id = ?`,
            )
            .run(title, body, submit ? 'pending' : 'draft', submit ? now : null, now, latest.id);
        } else {
          revisionId = randomUUID();
          this.handle.sqlite
            .prepare(
              `INSERT INTO forum_topic_revisions
                 (id, topic_id, revision_no, title, body_md, status, submitted_at, created_at, updated_at, version)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
            )
            .run(
              revisionId,
              topic.id,
              latest.revision_no + 1,
              title,
              body,
              submit ? 'pending' : 'draft',
              submit ? now : null,
              now,
              now,
            );
        }
        const result = this.handle.sqlite
          .prepare(
            `UPDATE forum_topics
             SET current_revision_id = ?, review_status = ?, title = CASE WHEN published_revision_id IS NULL THEN ? ELSE title END,
                 excerpt = CASE WHEN published_revision_id IS NULL THEN ? ELSE excerpt END,
                 updated_at = ?, version = version + 1
             WHERE id = ? AND version = ?`,
          )
          .run(
            revisionId,
            submit ? 'pending' : 'none',
            title,
            excerptOf(body),
            now,
            topic.id,
            input.version,
          );
        if (result.changes === 0) throw this.conflict('主题已被其他操作更新', topic.version);
      })
      .immediate();

    return this.getOwnTopic(actor.id, ref);
  }

  submitTopic(identity: ForumIdentity, ref: string, version: number): OwnTopicDetail {
    const actor = assertCanAuthor(identity);
    const topic = this.topicByRef(ref, { authorId: actor.id });
    if (!topic) throw appError('NOT_FOUND', '主题不存在');
    // 公告角色可能在创建草稿后被撤销；提交/编辑时必须按当前角色重新校验板块。
    this.assertTopicBoardAccess(topic, actor);
    if (topic.deleted_at) throw appError('CONFLICT', '主题已删除');
    if (topic.review_status === 'pending') throw appError('CONFLICT', '主题已提交审核');
    if (topic.version !== version) throw this.conflict('主题已被其他操作更新', topic.version);

    const latest = latestRevision(this.handle, topic.id);
    if (!latest) throw appError('NOT_FOUND', '主题版本不存在');
    if (latest.status === 'published' || latest.status === 'pending') {
      throw appError('CONFLICT', '当前没有可提交的草稿');
    }
    this.assertContent(latest.title, latest.body_md);
    const now = nowIso(this.now);

    this.handle.sqlite
      .transaction(() => {
        let revisionId = latest.id;
        if (latest.status === 'rejected') {
          revisionId = randomUUID();
          this.handle.sqlite
            .prepare(
              `INSERT INTO forum_topic_revisions
                 (id, topic_id, revision_no, title, body_md, status, submitted_at, created_at, updated_at, version)
               VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, 1)`,
            )
            .run(
              revisionId,
              topic.id,
              latest.revision_no + 1,
              latest.title,
              latest.body_md,
              now,
              now,
              now,
            );
        } else {
          this.handle.sqlite
            .prepare(
              `UPDATE forum_topic_revisions
               SET status = 'pending', submitted_at = ?, updated_at = ?, version = version + 1
               WHERE id = ?`,
            )
            .run(now, now, latest.id);
        }
        const result = this.handle.sqlite
          .prepare(
            `UPDATE forum_topics
             SET current_revision_id = ?, review_status = 'pending', updated_at = ?, version = version + 1
             WHERE id = ? AND version = ?`,
          )
          .run(revisionId, now, topic.id, version);
        if (result.changes === 0) throw this.conflict('主题已被其他操作更新', topic.version);
      })
      .immediate();

    return this.getOwnTopic(actor.id, ref);
  }

  listModerationQueue(input: { status?: string; limit?: number } = {}): Page<ModerationQueueItem> {
    const limit = clampLimit(input.limit);
    const status = input.status ?? 'pending';
    let rows: Array<
      RevisionRow & {
        topic_ref: string;
        board_slug: string;
        topic_version: number;
        author_name: string;
      }
    >;
    if (status === 'hidden') {
      rows = this.handle.sqlite
        .prepare(
          `SELECT r.*, t.ref AS topic_ref, t.board_slug AS board_slug,
                  t.version AS topic_version, t.author_name AS author_name
           FROM forum_topics t
           JOIN forum_topic_revisions r ON r.id = t.published_revision_id
           WHERE t.status = 'hidden' AND t.deleted_at IS NULL
           ORDER BY t.updated_at ASC, t.ref ASC
           LIMIT ?`,
        )
        .all(limit) as typeof rows;
    } else {
      if (!['pending', 'published', 'rejected'].includes(status)) {
        throw appError('VALIDATION_ERROR', '不支持的审核队列状态');
      }
      rows = this.handle.sqlite
        .prepare(
          `SELECT r.*, t.ref AS topic_ref, t.board_slug AS board_slug,
                  t.version AS topic_version, t.author_name AS author_name
           FROM forum_topic_revisions r
           JOIN forum_topics t ON t.id = r.topic_id
           WHERE r.status = ? AND t.deleted_at IS NULL
             AND (
               (? = 'published' AND t.status = 'published' AND t.published_revision_id = r.id)
               OR (? = 'rejected' AND t.review_status = 'rejected' AND t.current_revision_id = r.id)
               OR (? = 'pending' AND t.review_status = 'pending' AND t.current_revision_id = r.id)
             )
           ORDER BY COALESCE(r.submitted_at, r.updated_at) ASC, r.id ASC
           LIMIT ?`,
        )
        .all(status, status, status, status, limit) as typeof rows;
    }
    return {
      items: rows.map((row) => ({
        topicRef: row.topic_ref,
        revisionId: row.id,
        boardSlug: row.board_slug,
        title: row.title,
        excerpt: excerptOf(row.body_md),
        authorName: row.author_name || '已注销用户',
        revisionNo: row.revision_no,
        submittedAt: row.submitted_at,
        version: row.version,
        topicVersion: row.topic_version,
      })),
      nextCursor: null,
    };
  }

  decideRevision(identity: ForumIdentity, ref: string, input: DecideRevisionInput): OwnTopicDetail {
    const actor = assertCanModerate(identity);
    const topic = this.topicByRef(ref);
    if (!topic) throw appError('NOT_FOUND', '主题不存在');
    const revision = this.handle.sqlite
      .prepare('SELECT * FROM forum_topic_revisions WHERE id = ? AND topic_id = ?')
      .get(input.revisionId, topic.id) as RevisionRow | undefined;
    if (!revision) throw appError('NOT_FOUND', '主题版本不存在');
    if (revision.version !== input.version) {
      throw this.conflict('审核版本已被其他操作更新', revision.version);
    }
    if (revision.status !== 'pending') throw appError('CONFLICT', '该版本不在待审核状态');

    const now = nowIso(this.now);
    const reason = (input.reason ?? '').trim();
    if (input.decision === 'reject' && !reason) {
      throw appError('VALIDATION_ERROR', '退回必须填写理由');
    }

    this.handle.sqlite
      .transaction(() => {
        if (input.decision === 'approve') {
          this.handle.sqlite
            .prepare(
              `UPDATE forum_topic_revisions
               SET status = 'archived', updated_at = ?, version = version + 1
               WHERE topic_id = ? AND status = 'published' AND id <> ?`,
            )
            .run(now, topic.id, revision.id);
          this.handle.sqlite
            .prepare(
              `UPDATE forum_topic_revisions
               SET status = 'published', rejection_reason = NULL, reviewed_by = ?, reviewed_at = ?,
                   published_at = ?, updated_at = ?, version = version + 1
               WHERE id = ?`,
            )
            .run(actor.id, now, now, now, revision.id);
          this.handle.sqlite
            .prepare(
              `UPDATE forum_topics
               SET status = 'published', review_status = 'none', published_revision_id = ?,
                   title = ?, excerpt = ?, published_at = ?, last_activity_at = ?, updated_at = ?,
                   version = version + 1
               WHERE id = ?`,
            )
            .run(revision.id, revision.title, excerptOf(revision.body_md), now, now, now, topic.id);
          this.recordEvent(
            actor,
            'revision.publish',
            'revision',
            revision.id,
            'pending',
            'published',
            reason,
            {
              topicRef: topic.ref,
              revisionNo: revision.revision_no,
            },
          );
        } else {
          this.handle.sqlite
            .prepare(
              `UPDATE forum_topic_revisions
               SET status = 'rejected', rejection_reason = ?, reviewed_by = ?, reviewed_at = ?,
                   updated_at = ?, version = version + 1
               WHERE id = ?`,
            )
            .run(reason, actor.id, now, now, revision.id);
          this.handle.sqlite
            .prepare(
              `UPDATE forum_topics
               SET review_status = 'rejected', updated_at = ?, version = version + 1
               WHERE id = ?`,
            )
            .run(now, topic.id);
          this.recordEvent(
            actor,
            'revision.reject',
            'revision',
            revision.id,
            'pending',
            'rejected',
            reason,
            {
              topicRef: topic.ref,
              revisionNo: revision.revision_no,
            },
          );
        }
      })
      .immediate();

    return this.getModerationTopic(ref);
  }

  moderateTopic(identity: ForumIdentity, ref: string, input: ModerateTopicInput): OwnTopicDetail {
    const actor = assertCanModerate(identity);
    const topic = this.topicByRef(ref);
    if (!topic) throw appError('NOT_FOUND', '主题不存在');
    if (topic.version !== input.version) throw this.conflict('主题已被其他操作更新', topic.version);
    if (topic.deleted_at && input.action !== 'delete') throw appError('CONFLICT', '主题已删除');

    const now = nowIso(this.now);
    const reason = (input.reason ?? '').trim();
    const fromStatus: string = topic.status;
    let toStatus: string = topic.status;
    const patch: Record<string, string | number | null> = { updated_at: now };
    switch (input.action) {
      case 'hide':
        if (topic.status !== 'published' || !topic.published_revision_id) {
          throw appError('CONFLICT', '只有已发布主题可以隐藏');
        }
        patch['status'] = 'hidden';
        toStatus = 'hidden';
        break;
      case 'restore':
        if (!topic.published_revision_id) throw appError('CONFLICT', '主题没有可恢复的已发布版本');
        patch['status'] = 'published';
        toStatus = 'published';
        break;
      case 'pin':
        patch['pinned'] = 1;
        break;
      case 'unpin':
        patch['pinned'] = 0;
        break;
      case 'lock':
        patch['locked'] = 1;
        break;
      case 'unlock':
        patch['locked'] = 0;
        break;
      case 'delete':
        patch['deleted_at'] = now;
        break;
      default: {
        const exhaustive: never = input.action;
        throw appError('VALIDATION_ERROR', `不支持的操作：${String(exhaustive)}`);
      }
    }

    const assignments = Object.keys(patch)
      .map((column) => `${column} = ?`)
      .join(', ');
    const result = this.handle.sqlite
      .prepare(
        `UPDATE forum_topics SET ${assignments}, version = version + 1
         WHERE id = ? AND version = ?`,
      )
      .run(...Object.values(patch), topic.id, input.version);
    if (result.changes === 0) throw this.conflict('主题已被其他操作更新', topic.version);

    this.recordEvent(
      actor,
      `topic.${input.action}`,
      'topic',
      topic.id,
      fromStatus,
      toStatus,
      reason,
      { topicRef: topic.ref },
    );
    return this.getModerationTopic(ref);
  }

  listModerationAudit(input: { limit?: number } = {}): Array<{
    id: string;
    actorId: string | null;
    actorName: string;
    action: string;
    targetType: string;
    targetId: string;
    fromStatus: string | null;
    toStatus: string | null;
    reason: string;
    createdAt: string;
  }> {
    const limit = Math.min(200, Math.max(1, Math.floor(input.limit ?? 100)));
    const rows = this.handle.sqlite
      .prepare(
        `SELECT id, actor_id, actor_name, action, target_type, target_id, from_status, to_status, reason, created_at
         FROM forum_moderation_events ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(limit) as Array<{
      id: string;
      actor_id: string | null;
      actor_name: string;
      action: string;
      target_type: string;
      target_id: string;
      from_status: string | null;
      to_status: string | null;
      reason: string;
      created_at: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      actorId: row.actor_id,
      actorName: row.actor_name,
      action: row.action,
      targetType: row.target_type,
      targetId: row.target_id,
      fromStatus: row.from_status,
      toStatus: row.to_status,
      reason: row.reason,
      createdAt: row.created_at,
    }));
  }

  listForumRoles(): Array<{
    userId: string;
    userName: string;
    role: string;
    grantedBy: string | null;
    createdAt: string;
  }> {
    const rows = this.handle.sqlite
      .prepare(
        `SELECT a.user_id, u.name AS user_name, a.role, a.granted_by, a.created_at
         FROM forum_role_assignments a
         LEFT JOIN users u ON u.id = a.user_id
         ORDER BY a.role ASC, a.created_at ASC`,
      )
      .all() as Array<{
      user_id: string;
      user_name: string | null;
      role: string;
      granted_by: string | null;
      created_at: string;
    }>;
    return rows.map((row) => ({
      userId: row.user_id,
      userName: row.user_name ?? '已注销用户',
      role: row.role,
      grantedBy: row.granted_by,
      createdAt: row.created_at,
    }));
  }

  grantForumRole(platformAdminId: string, userId: string, role: 'announcer' | 'moderator'): void {
    assertPlatformAdmin(this.handle, platformAdminId);
    const target = this.handle.sqlite.prepare('SELECT id FROM users WHERE id = ?').get(userId);
    if (!target) throw appError('NOT_FOUND', '用户不存在');
    const now = nowIso(this.now);
    this.handle.sqlite
      .prepare(
        `INSERT INTO forum_role_assignments (user_id, role, granted_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id, role) DO UPDATE SET granted_by = excluded.granted_by, updated_at = excluded.updated_at`,
      )
      .run(userId, role, platformAdminId, now, now);
  }

  revokeForumRole(platformAdminId: string, userId: string, role: string): void {
    assertPlatformAdmin(this.handle, platformAdminId);
    this.handle.sqlite
      .prepare('DELETE FROM forum_role_assignments WHERE user_id = ? AND role = ?')
      .run(userId, role);
  }

  // ---------------------------------------------------------------- internals

  private topicByRef(ref: string, options: { authorId?: string } = {}): TopicRow | null {
    const row = options.authorId
      ? (this.handle.sqlite
          .prepare('SELECT * FROM forum_topics WHERE ref = ? AND author_id = ?')
          .get(ref, options.authorId) as TopicRow | undefined)
      : (this.handle.sqlite.prepare('SELECT * FROM forum_topics WHERE ref = ?').get(ref) as
          TopicRow | undefined);
    return row ?? null;
  }

  /** 公告板块的写权限必须按「当前」角色判断，不能只依赖创建时的检查。 */
  private assertTopicBoardAccess(topic: TopicRow, actor: ForumIdentity): void {
    const board = this.board(topic.board_slug);
    if (!board) throw appError('NOT_FOUND', '板块不存在');
    assertCanAnnounce(actor, board.announceOnly);
  }

  private ownDetail(row: TopicRow): OwnTopicDetail {
    const revisions = this.handle.sqlite
      .prepare('SELECT * FROM forum_topic_revisions WHERE topic_id = ? ORDER BY revision_no DESC')
      .all(row.id) as RevisionRow[];
    const latest = revisions[0] ?? null;
    const published =
      revisions.find((revision) => revision.id === row.published_revision_id) ?? null;
    return {
      ...toOwnSummary(row, latest),
      revisions: revisions.map(toRevisionView),
      publishedRevision: published ? toRevisionView(published) : null,
      latestRevision: latest ? toRevisionView(latest) : null,
    };
  }

  private assertContent(title: string, body: string): void {
    if (!title || title.length > 200) {
      throw appError('VALIDATION_ERROR', '标题必填且不超过 200 字');
    }
    if (!body || body.length > 20_000) {
      throw appError('VALIDATION_ERROR', '正文必填且不超过 20000 字');
    }
  }

  private newRef(): string {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const ref = `t_${randomBytes(9).toString('base64url')}`;
      if (!this.handle.sqlite.prepare('SELECT 1 FROM forum_topics WHERE ref = ?').get(ref)) {
        return ref;
      }
    }
    throw appError('INTERNAL', '无法生成主题引用');
  }

  private conflict(message: string, currentVersion: number): Error {
    return appError('CONFLICT', message, { currentVersion });
  }

  private recordEvent(
    actor: ForumIdentity,
    action: string,
    targetType: string,
    targetId: string,
    fromStatus: string | null,
    toStatus: string | null,
    reason: string,
    metadata: Record<string, unknown>,
  ): void {
    this.handle.sqlite
      .prepare(
        `INSERT INTO forum_moderation_events
           (id, actor_id, actor_name, action, target_type, target_id, from_status, to_status, reason, metadata_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        actor.id,
        actor.name,
        action,
        targetType,
        targetId,
        fromStatus,
        toStatus,
        reason,
        JSON.stringify(metadata),
        nowIso(this.now),
      );
  }
}

export { ANNOUNCEMENT_BOARD_SLUG };
export type { ForumAccess };
