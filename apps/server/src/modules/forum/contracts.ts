/**
 * TAN-11118 / F01：技术论坛对外契约类型。
 *
 * 关键语义（与 docs/forum-design/F01-data-model-and-access.md 一致）：
 * - `ref` 是对外稳定引用，公开链接/跨端深链只用它；内部关联用 UUID `id`。
 * - `status` 是公开投影状态；`reviewStatus` 是审核流状态，两者分离。
 * - 公开接口只返回 published 投影；作者私有版本走 /api/forum/me/*。
 */

export const FORUM_BOARD_SLUGS = [
  'start',
  'practice',
  'agent',
  'models',
  'mcp',
  'memory',
  'share',
  'daxe',
] as const;

export type ForumBoardSlug = (typeof FORUM_BOARD_SLUGS)[number];

export const ANNOUNCEMENT_BOARD_SLUG: ForumBoardSlug = 'daxe';

export type TopicStatus = 'draft' | 'published' | 'hidden';
export type TopicReviewStatus = 'none' | 'pending' | 'rejected';
export type RevisionStatus = 'draft' | 'pending' | 'published' | 'rejected' | 'archived';
export type ModerationDecision = 'approve' | 'reject';
export type ModerationAction = 'hide' | 'restore' | 'pin' | 'unpin' | 'lock' | 'unlock' | 'delete';

export interface ForumBoard {
  slug: string;
  name: string;
  description: string;
  postingTip: string;
  position: number;
  announceOnly: boolean;
}

/**
 * 公开作者投影只允许论坛昵称与经批准的头像；不返回邮箱、内部账号 id 或团队信息。
 * 头像审核在 F03/F06 接入，F01 统一为 null。
 */
export interface ForumAuthor {
  name: string;
  avatarUrl: string | null;
}

export interface PublicTopicSummary {
  ref: string;
  boardSlug: string;
  title: string;
  excerpt: string;
  author: ForumAuthor;
  pinned: boolean;
  solved: boolean;
  replyCount: number;
  publishedAt: string | null;
  lastActivityAt: string;
}

export interface PublicTopicDetail extends PublicTopicSummary {
  bodyMarkdown: string;
}

export interface TopicRevisionView {
  id: string;
  revisionNo: number;
  title: string;
  bodyMarkdown: string;
  status: RevisionStatus;
  rejectionReason: string | null;
  submittedAt: string | null;
  reviewedAt: string | null;
  publishedAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface OwnTopicSummary extends PublicTopicSummary {
  status: TopicStatus;
  reviewStatus: TopicReviewStatus;
  /** 主题级乐观锁版本；PATCH / submit / 管理动作必须带回。 */
  version: number;
  locked: boolean;
  latestRevisionId: string | null;
  latestRevisionStatus: RevisionStatus | null;
  rejectionReason: string | null;
  updatedAt: string;
}

export interface OwnTopicDetail extends OwnTopicSummary {
  revisions: TopicRevisionView[];
  publishedRevision: TopicRevisionView | null;
  latestRevision: TopicRevisionView | null;
}

export interface ModerationTopicView extends OwnTopicDetail {
  boardSlug: string;
}

export interface ModerationQueueItem {
  topicRef: string;
  revisionId: string;
  boardSlug: string;
  title: string;
  excerpt: string;
  authorName: string;
  revisionNo: number;
  submittedAt: string | null;
  version: number;
  topicVersion: number;
}

export interface ForumAccess {
  role: 'guest' | 'author' | 'announcer' | 'moderator' | 'admin';
  canAuthor: boolean;
  canAnnounce: boolean;
  canModerate: boolean;
}

export interface ListPublicTopicsInput {
  board?: string | undefined;
  sort?: 'recent' | 'active' | 'solved' | undefined;
  q?: string | undefined;
  limit?: number | undefined;
  cursor?: string | undefined;
}

export interface ListOwnTopicsInput {
  status?: TopicStatus | undefined;
  includeDeleted?: boolean | undefined;
  limit?: number | undefined;
  cursor?: string | undefined;
}

export interface CreateTopicInput {
  boardSlug: string;
  title: string;
  bodyMarkdown: string;
  /** 默认 true：创建后直接进入待审核；false 时仅保存个人草稿。 */
  submit?: boolean | undefined;
}

export interface ReviseTopicInput {
  version: number;
  title?: string | undefined;
  bodyMarkdown?: string | undefined;
  submit?: boolean | undefined;
}

export interface DecideRevisionInput {
  revisionId: string;
  decision: ModerationDecision;
  reason?: string | undefined;
  version: number;
}

export interface ModerateTopicInput {
  action: ModerationAction;
  version: number;
  reason?: string | undefined;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}
