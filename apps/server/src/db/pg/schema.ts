/**
 * Postgres 权威源 schema（M6 / ADR-0006 §3 租户模型）。
 *
 * 约定：
 * - 所有业务表必须带 `team_id NOT NULL REFERENCES teams(id)`（ADR-0006 §3 强制规则 1）；
 * - 唯一约束按 team 作用域：labels(team_id,name)、issues(team_id,identifier)（规则 2）；
 * - 查询/写入必须带 team_id，由服务端从鉴权上下文解析（规则 3）；
 * - 乐观锁：`version INTEGER NOT NULL DEFAULT 1`。
 *
 * 本文件只描述 Postgres 方言，不参与现有 SQLite 运行时；起库验证见 TAN-9884。
 */
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

/** ADR-0006 §3：team 成员角色（与 drizzle/pg/0001_init.sql 的 member_role 枚举一致）。 */
export const memberRoleEnum = pgEnum('member_role', ['owner', 'admin', 'member', 'viewer']);

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
};

/** ADR-0006 §3：计费/SSO/配额边界。 */
export const workspaces = pgTable('workspaces', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  plan: text('plan').notNull().default('free'),
  ...timestamps,
});

/** ADR-0006 §3：数据隔离边界；key 在 workspace 内唯一。 */
export const teams = pgTable(
  'teams',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    name: text('name').notNull(),
    /** TAN-11012：团队允许/归档的模板字段（JSON）。 */
    templateFieldPolicy: jsonb('template_field_policy')
      .notNull()
      .default(sql`'{"allowedFields":["title","description","state","priority","assigneeType","assigneeId","labelIds","projectId","estimate","dueAt"],"archivedFields":[]}'::jsonb`),
    ...timestamps,
  },
  (table) => [unique('teams_workspace_key_unique').on(table.workspaceId, table.key)],
);

/** ADR-0006 §3：全局身份，跨 workspace 复用。 */
export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull().unique(),
  name: text('name').notNull(),
  avatarUrl: text('avatar_url'),
  ...timestamps,
});

/** ADR-0006 §3：用户加入 team 的关系与角色。 */
export const members = pgTable(
  'members',
  {
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: memberRoleEnum('role').notNull().default('member'),
    status: text('status').notNull().default('active'),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.teamId, table.userId] }),
    index('idx_members_user').on(table.userId),
  ],
);

/** ADR-0006 §3：项目（业务表，带 team_id）。 */
export const projects = pgTable(
  'projects',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    description: text('description'),
    state: text('state').notNull().default('planned'),
    leadId: uuid('lead_id').references(() => users.id, { onDelete: 'set null' }),
    startAt: timestamp('start_at', { withTimezone: true }),
    targetAt: timestamp('target_at', { withTimezone: true }),
    ...timestamps,
    version: integer('version').notNull().default(1),
  },
  (table) => [
    unique('projects_team_slug_unique').on(table.teamId, table.slug),
    index('idx_projects_team').on(table.teamId),
  ],
);

/** ADR-0006 §3：issue（业务表，带 team_id；编号按 team 唯一）。 */
export const issues = pgTable(
  'issues',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    identifier: text('identifier').notNull(),
    title: text('title').notNull(),
    description: text('description'),
    state: text('state').notNull().default('backlog'),
    priority: text('priority').notNull().default('none'),
    assigneeType: text('assignee_type'),
    assigneeId: text('assignee_id'),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'set null' }),
    parentId: uuid('parent_id').references((): AnyPgColumn => issues.id, { onDelete: 'set null' }),
    estimate: integer('estimate'),
    dueAt: timestamp('due_at', { withTimezone: true }),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    ...timestamps,
    version: integer('version').notNull().default(1),
  },
  (table) => [
    unique('issues_team_identifier_unique').on(table.teamId, table.identifier),
    index('idx_issues_team_state').on(table.teamId, table.state),
    index('idx_issues_team_project').on(table.teamId, table.projectId),
    index('idx_issues_assignee').on(table.assigneeType, table.assigneeId),
    // 与 0001_init.sql 的 issues_assignee_pair 保持一致：type/id 必须成对。
    check(
      'issues_assignee_pair',
      sql`(assignee_type is null) = (assignee_id is null)`,
    ),
  ],
);

/** TAN-11011：事项标签组（team_id 为空表示全局组）。 */
export const labelGroups = pgTable(
  'label_groups',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    teamId: uuid('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    position: integer('position').notNull().default(0),
    isExclusive: boolean('is_exclusive').notNull().default(false),
    isActive: boolean('is_active').notNull().default(true),
    replacesGroupId: uuid('replaces_group_id'),
    ...timestamps,
  },
  (table) => [
    unique('label_groups_team_name_unique').on(table.teamId, table.name),
    index('idx_label_groups_team').on(table.teamId),
  ],
);

/** TAN-11012：工作区/团队事项模板；workspace 隔离，team_id 为空表示工作区共享。 */
export const issueTemplates = pgTable(
  'issue_templates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    teamId: uuid('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    valuesJson: jsonb('values_json').notNull().default(sql`'{}'::jsonb`),
    customFieldsJson: jsonb('custom_fields_json').notNull().default(sql`'[]'::jsonb`),
    isActive: boolean('is_active').notNull().default(true),
    isDefault: boolean('is_default').notNull().default(false),
    createdBy: text('created_by').notNull().default('local-user'),
    ...timestamps,
    version: integer('version').notNull().default(1),
  },
  (table) => [
    index('idx_issue_templates_team_active').on(table.teamId, table.isActive),
    index('idx_issue_templates_workspace').on(table.workspaceId, table.isActive),
    uniqueIndex('issue_templates_team_name_unique')
      .on(table.teamId, table.name)
      .where(sql`${table.teamId} is not null`),
    uniqueIndex('issue_templates_workspace_name_unique')
      .on(table.name)
      .where(sql`${table.teamId} is null`),
    uniqueIndex('issue_templates_team_default_unique')
      .on(table.teamId)
      .where(sql`${table.teamId} is not null and ${table.isDefault} = true`),
    uniqueIndex('issue_templates_workspace_default_unique')
      .on(table.isDefault)
      .where(sql`${table.teamId} is null and ${table.isDefault} = true`),
  ],
);

/** ADR-0006 §3：标签（team 作用域唯一）。 */
export const labels = pgTable(
  'labels',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    color: text('color').notNull().default('#6B6B72'),
    description: text('description'),
    groupId: uuid('group_id').references(() => labelGroups.id, { onDelete: 'set null' }),
    ...timestamps,
  },
  (table) => [
    unique('labels_team_name_unique').on(table.teamId, table.name),
    index('idx_labels_group').on(table.groupId),
  ],
);

/** issue ↔ label 多对多。 */
export const issueLabels = pgTable(
  'issue_labels',
  {
    issueId: uuid('issue_id')
      .notNull()
      .references(() => issues.id, { onDelete: 'cascade' }),
    labelId: uuid('label_id')
      .notNull()
      .references(() => labels.id, { onDelete: 'cascade' }),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
  },
  (table) => [
    primaryKey({ columns: [table.issueId, table.labelId] }),
    index('idx_issue_labels_team').on(table.teamId),
  ],
);

/** ADR-0006 §3：任务/运行（业务表，带 team_id）。 */
export const tasks = pgTable(
  'tasks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    issueId: uuid('issue_id').references(() => issues.id, { onDelete: 'set null' }),
    agentId: text('agent_id').notNull(),
    kind: text('kind').notNull().default('run'),
    status: text('status').notNull().default('queued'),
    payload: jsonb('payload'),
    result: jsonb('result'),
    attempts: integer('attempts').notNull().default(0),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    idempotencyKey: text('idempotency_key'),
    enabled: boolean('enabled').notNull().default(true),
    ...timestamps,
    version: integer('version').notNull().default(1),
  },
  (table) => [
    index('idx_tasks_team_status').on(table.teamId, table.status),
    index('idx_tasks_issue').on(table.issueId),
    unique('tasks_idempotency_unique').on(table.teamId, table.idempotencyKey),
  ],
);

/* -------------------------------------------------------------------------
 * TAN-11118 / F01：技术论坛（全局社区数据；不按 team_id 隔离）
 *
 * - 论坛内容与团队事项/会话/记忆分别授权：这些表不带 team_id；
 * - board.slug 是稳定公开标识，8 个种子值由 0004_forum.sql 写入；
 * - topic.ref 是对外稳定引用，topic.id / revision.id 是内部 UUID；
 * - topic.status 只描述公开投影，review_status 描述审核流；
 * - 软删除使用 deleted_at，公开查询永远过滤 deleted_at IS NULL。
 * ---------------------------------------------------------------------- */

/** F01：论坛板块（design docs/forum-design/README.md 的 8 个稳定 slug）。 */
export const forumBoards = pgTable(
  'forum_boards',
  {
    slug: text('slug').primaryKey(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    postingTip: text('posting_tip').notNull().default(''),
    position: integer('position').notNull().default(0),
    announceOnly: boolean('announce_only').notNull().default(false),
    ...timestamps,
  },
  (table) => [
    index('idx_forum_boards_position').on(table.position, table.slug),
    check('forum_boards_announce_only_check', sql`announce_only in (false, true)`),
  ],
);

/** F01：主题（公开投影状态与审核状态分离）。 */
export const forumTopics = pgTable(
  'forum_topics',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ref: text('ref').notNull(),
    boardSlug: text('board_slug')
      .notNull()
      .references(() => forumBoards.slug, { onDelete: 'restrict' }),
    authorId: uuid('author_id').references(() => users.id, { onDelete: 'set null' }),
    authorName: text('author_name').notNull().default(''),
    status: text('status').notNull().default('draft'),
    reviewStatus: text('review_status').notNull().default('none'),
    title: text('title').notNull().default(''),
    excerpt: text('excerpt').notNull().default(''),
    currentRevisionId: uuid('current_revision_id'),
    publishedRevisionId: uuid('published_revision_id'),
    pinned: boolean('pinned').notNull().default(false),
    locked: boolean('locked').notNull().default(false),
    solved: boolean('solved').notNull().default(false),
    replyCount: integer('reply_count').notNull().default(0),
    lastActivityAt: timestamp('last_activity_at', { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    ...timestamps,
    version: integer('version').notNull().default(1),
  },
  (table) => [
    uniqueIndex('forum_topics_ref_unique').on(table.ref),
    index('idx_forum_topics_public').on(table.status, table.deletedAt, table.pinned, table.lastActivityAt),
    index('idx_forum_topics_author').on(table.authorId, table.updatedAt),
    index('idx_forum_topics_board').on(table.boardSlug, table.status, table.lastActivityAt),
    index('idx_forum_topics_review').on(table.reviewStatus, table.updatedAt),
    check('forum_topics_status_check', sql`status in ('draft', 'published', 'hidden')`),
    check('forum_topics_review_status_check', sql`review_status in ('none', 'pending', 'rejected')`),
  ],
);

/** F01：主题版本（发布/重提都保留历史，禁止覆盖已发布版本）。 */
export const forumTopicRevisions = pgTable(
  'forum_topic_revisions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    topicId: uuid('topic_id')
      .notNull()
      .references(() => forumTopics.id, { onDelete: 'cascade' }),
    revisionNo: integer('revision_no').notNull(),
    title: text('title').notNull(),
    bodyMd: text('body_md').notNull(),
    status: text('status').notNull().default('draft'),
    rejectionReason: text('rejection_reason'),
    reviewedBy: uuid('reviewed_by').references(() => users.id, { onDelete: 'set null' }),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    ...timestamps,
    version: integer('version').notNull().default(1),
  },
  (table) => [
    uniqueIndex('forum_topic_revisions_topic_no_unique').on(table.topicId, table.revisionNo),
    uniqueIndex('forum_topic_revisions_one_pending')
      .on(table.topicId)
      .where(sql`status = 'pending'`),
    uniqueIndex('forum_topic_revisions_one_published')
      .on(table.topicId)
      .where(sql`status = 'published'`),
    index('idx_forum_topic_revisions_status').on(table.status, table.submittedAt),
    index('idx_forum_topic_revisions_topic').on(table.topicId, table.revisionNo),
    check(
      'forum_topic_revisions_status_check',
      sql`status in ('draft', 'pending', 'published', 'rejected', 'archived')`,
    ),
  ],
);

/** F01：回复（一层引用，父回复删除时保留子回复）。 */
export const forumReplies = pgTable(
  'forum_replies',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    topicId: uuid('topic_id')
      .notNull()
      .references(() => forumTopics.id, { onDelete: 'cascade' }),
    parentReplyId: uuid('parent_reply_id').references((): AnyPgColumn => forumReplies.id, {
      onDelete: 'set null',
    }),
    authorId: uuid('author_id').references(() => users.id, { onDelete: 'set null' }),
    authorName: text('author_name').notNull().default(''),
    bodyMd: text('body_md').notNull(),
    status: text('status').notNull().default('published'),
    reactionCount: integer('reaction_count').notNull().default(0),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    ...timestamps,
    version: integer('version').notNull().default(1),
  },
  (table) => [
    index('idx_forum_replies_topic').on(table.topicId, table.status, table.createdAt),
    index('idx_forum_replies_parent').on(table.parentReplyId),
    index('idx_forum_replies_author').on(table.authorId, table.createdAt),
    check('forum_replies_status_check', sql`status in ('published', 'hidden', 'deleted')`),
  ],
);

/** F01：点赞（同用户+目标+类型唯一，重复请求幂等）。 */
export const forumReactions = pgTable(
  'forum_reactions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    targetType: text('target_type').notNull(),
    targetId: text('target_id').notNull(),
    kind: text('kind').notNull().default('like'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('forum_reactions_target_unique').on(
      table.userId,
      table.targetType,
      table.targetId,
      table.kind,
    ),
    index('idx_forum_reactions_target').on(table.targetType, table.targetId, table.kind),
    check('forum_reactions_target_type_check', sql`target_type in ('topic', 'reply')`),
    check('forum_reactions_kind_check', sql`kind in ('like')`),
  ],
);

/** F01：举报（同一举报人对同一目标最多一条 open）。 */
export const forumReports = pgTable(
  'forum_reports',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    reporterId: uuid('reporter_id').references(() => users.id, { onDelete: 'set null' }),
    targetType: text('target_type').notNull(),
    targetId: text('target_id').notNull(),
    reason: text('reason').notNull(),
    status: text('status').notNull().default('open'),
    resolution: text('resolution'),
    handledBy: uuid('handled_by').references(() => users.id, { onDelete: 'set null' }),
    handledAt: timestamp('handled_at', { withTimezone: true }),
    ...timestamps,
    version: integer('version').notNull().default(1),
  },
  (table) => [
    uniqueIndex('forum_reports_one_open')
      .on(table.reporterId, table.targetType, table.targetId)
      .where(sql`status = 'open'`),
    index('idx_forum_reports_status').on(table.status, table.createdAt),
    index('idx_forum_reports_target').on(table.targetType, table.targetId),
    check('forum_reports_target_type_check', sql`target_type in ('topic', 'reply')`),
    check('forum_reports_status_check', sql`status in ('open', 'resolved', 'dismissed')`),
  ],
);

/** F01：附件引用（只存对象存储 key 与校验信息）。 */
export const forumMediaRefs = pgTable(
  'forum_media_refs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    topicId: uuid('topic_id').references(() => forumTopics.id, { onDelete: 'set null' }),
    revisionId: uuid('revision_id').references(() => forumTopicRevisions.id, {
      onDelete: 'set null',
    }),
    uploaderId: uuid('uploader_id').references(() => users.id, { onDelete: 'set null' }),
    kind: text('kind').notNull().default('file'),
    storageKey: text('storage_key').notNull(),
    mimeType: text('mime_type').notNull().default(''),
    byteSize: integer('byte_size').notNull().default(0),
    sha256: text('sha256').notNull().default(''),
    width: integer('width'),
    height: integer('height'),
    status: text('status').notNull().default('staged'),
    ...timestamps,
  },
  (table) => [
    unique('forum_media_refs_storage_key_unique').on(table.storageKey),
    index('idx_forum_media_refs_revision').on(table.revisionId, table.status),
    index('idx_forum_media_refs_topic').on(table.topicId, table.status),
    check('forum_media_refs_kind_check', sql`kind in ('image', 'file')`),
    check(
      'forum_media_refs_status_check',
      sql`status in ('staged', 'published', 'rejected', 'removed')`,
    ),
  ],
);

/** F01：审核日志（不复制正文，只记录动作/状态/理由/资源引用）。 */
export const forumModerationEvents = pgTable(
  'forum_moderation_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    /** 操作者昵称快照；用户被删除后 actor_id 置空，但审计仍可追溯。 */
    actorName: text('actor_name').notNull().default(''),
    action: text('action').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id').notNull(),
    fromStatus: text('from_status'),
    toStatus: text('to_status'),
    reason: text('reason').notNull().default(''),
    metadataJson: jsonb('metadata_json').notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_forum_moderation_events_target').on(table.targetType, table.targetId, table.createdAt),
    index('idx_forum_moderation_events_actor').on(table.actorId, table.createdAt),
  ],
);

/** F01：论坛作用域角色（announcer 仅公告；moderator 仅论坛审核）。 */
export const forumRoleAssignments = pgTable(
  'forum_role_assignments',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').notNull(),
    grantedBy: uuid('granted_by').references(() => users.id, { onDelete: 'set null' }),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.role] }),
    index('idx_forum_role_assignments_role').on(table.role, table.userId),
    check('forum_role_assignments_role_check', sql`role in ('announcer', 'moderator')`),
  ],
);

/** TAN-11265：Daxe Studio 项目配置表（带 team_id 租户边界）。 */
export const studioProjects = pgTable(
  'studio_projects',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'set null' }),
    name: text('name').notNull(),
    slug: text('slug'),
    workspacePath: text('workspace_path').notNull(),
    projectType: text('project_type').notNull().default('web'),
    previewKind: text('preview_kind').notNull().default('web'),
    adapterId: text('adapter_id').notNull().default('vite-web'),
    configSummaryJson: jsonb('config_summary_json').notNull().default(sql`'{}'::jsonb`),
    configHash: text('config_hash'),
    lastOpenedAt: timestamp('last_opened_at', { withTimezone: true }),
    ...timestamps,
    version: integer('version').notNull().default(1),
  },
  (table) => [
    uniqueIndex('studio_projects_team_workspace_unique').on(table.teamId, table.workspacePath),
    index('idx_studio_projects_team').on(table.teamId, table.updatedAt),
    index('idx_studio_projects_project').on(table.projectId),
    index('idx_studio_projects_type').on(table.projectType, table.updatedAt),
    check(
      'studio_projects_type_check',
      sql`project_type in ('web', 'app', 'game', 'server', 'ai', 'custom')`,
    ),
    check(
      'studio_projects_preview_kind_check',
      sql`preview_kind in ('web', 'device-stream', 'window-capture', 'api-console')`,
    ),
  ],
);

/** TAN-11265：Daxe Studio 运行会话表（带 team_id 租户边界）。 */
export const studioSessions = pgTable(
  'studio_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    studioProjectId: uuid('studio_project_id')
      .notNull()
      .references(() => studioProjects.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'set null' }),
    serviceId: text('service_id').notNull().default('web'),
    adapterId: text('adapter_id').notNull().default('vite-web'),
    worktreeId: text('worktree_id'),
    targetDeviceId: text('target_device_id').notNull().default('local'),
    phase: text('phase').notNull().default('idle'),
    upstreamPort: integer('upstream_port'),
    proxyPort: integer('proxy_port'),
    previewUrl: text('preview_url'),
    sessionNonce: text('session_nonce').notNull(),
    pid: integer('pid'),
    lastError: text('last_error'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    stoppedAt: timestamp('stopped_at', { withTimezone: true }),
    lastActiveAt: timestamp('last_active_at', { withTimezone: true }).notNull().defaultNow(),
    ...timestamps,
    version: integer('version').notNull().default(1),
  },
  (table) => [
    index('idx_studio_sessions_team').on(table.teamId, table.phase, table.lastActiveAt),
    index('idx_studio_sessions_project').on(table.studioProjectId, table.serviceId, table.updatedAt),
    index('idx_studio_sessions_phase').on(table.phase, table.lastActiveAt),
    check(
      'studio_sessions_phase_check',
      sql`phase in ('idle', 'preparing', 'installing', 'starting', 'ready', 'reloading', 'building', 'stopping', 'stopped', 'sleeping', 'error')`,
    ),
  ],
);

export const studioAnnotations = pgTable(
  'studio_annotations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    studioProjectId: uuid('studio_project_id')
      .notNull()
      .references(() => studioProjects.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'set null' }),
    sessionId: uuid('session_id'),
    route: text('route').notNull().default('/'),
    status: text('status').notNull().default('pending'),
    severity: text('severity').notNull().default('issue'),
    comment: text('comment').notNull(),
    resolutionNote: text('resolution_note'),
    elementJson: jsonb('element_json').notNull(),
    screenshotAssetId: text('screenshot_asset_id'),
    authorType: text('author_type').notNull().default('user'),
    authorId: text('author_id'),
    resolvedBy: text('resolved_by'),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    ...timestamps,
    version: integer('version').notNull().default(1),
  },
  (table) => [
    index('idx_studio_annotations_team').on(table.teamId, table.status, table.updatedAt),
    index('idx_studio_annotations_project').on(table.studioProjectId, table.status, table.updatedAt),
    index('idx_studio_annotations_route').on(table.studioProjectId, table.route, table.createdAt),
    check(
      'studio_annotations_status_check',
      sql`status in ('pending', 'in_progress', 'resolved', 'dismissed')`,
    ),
    check(
      'studio_annotations_severity_check',
      sql`severity in ('info', 'suggestion', 'issue', 'blocker')`,
    ),
    check('studio_annotations_author_type_check', sql`author_type in ('user', 'agent')`),
  ],
);

export type Workspace = typeof workspaces.$inferSelect;
export type Team = typeof teams.$inferSelect;
export type User = typeof users.$inferSelect;
export type Member = typeof members.$inferSelect;
export type Project = typeof projects.$inferSelect;
export type Issue = typeof issues.$inferSelect;
export type Label = typeof labels.$inferSelect;
export type Task = typeof tasks.$inferSelect;
export type StudioProject = typeof studioProjects.$inferSelect;
export type StudioSession = typeof studioSessions.$inferSelect;

/** TAN-11271：Studio 远程模板市场源（team_id 可空：私有/公开模板源跨租户边界表）。 */
export const studioTemplateRegistries = pgTable(
  'studio_template_registries',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    url: text('url').notNull(),
    description: text('description'),
    homepage: text('homepage'),
    visibility: text('visibility').notNull().default('private'),
    ownerId: text('owner_id'),
    teamId: uuid('team_id').references(() => teams.id, { onDelete: 'set null' }),
    enabled: boolean('enabled').notNull().default(true),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
    lastSyncStatus: text('last_sync_status'),
    lastSyncError: text('last_sync_error'),
    templateCount: integer('template_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_studio_template_registries_owner').on(table.ownerId, table.updatedAt),
    index('idx_studio_template_registries_team').on(table.teamId, table.updatedAt),
    check(
      'studio_template_registries_visibility_check',
      sql`visibility in ('private', 'team', 'public')`,
    ),
  ],
);

/** TAN-11271：Studio 用户模板市场表（内置覆盖 / 上传 / 导出 / Git / 远程市场源）。 */
export const studioTemplates = pgTable(
  'studio_templates',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    version: text('version').notNull().default('1.0.0'),
    projectType: text('project_type').notNull().default('web'),
    platformsJson: jsonb('platforms_json').notNull().default(sql`'["web"]'::jsonb`),
    adapter: text('adapter').notNull().default('vite-web'),
    previewKind: text('preview_kind').notNull().default('web'),
    sourceType: text('source_type').notNull().default('upload_zip'),
    visibility: text('visibility').notNull().default('private'),
    status: text('status').notNull().default('published'),
    category: text('category'),
    tagsJson: jsonb('tags_json').notNull().default(sql`'[]'::jsonb`),
    authorJson: jsonb('author_json'),
    license: text('license'),
    homepage: text('homepage'),
    previewImage: text('preview_image'),
    supportsDesignPreset: boolean('supports_design_preset').notNull().default(true),
    defaultDesignPresetId: text('default_design_preset_id'),
    variablesJson: jsonb('variables_json').notNull().default(sql`'[]'::jsonb`),
    filesRoot: text('files_root').notNull().default('files'),
    ignorePatternsJson: jsonb('ignore_patterns_json').notNull().default(sql`'[]'::jsonb`),
    postScaffoldCommandsJson: jsonb('post_scaffold_commands_json')
      .notNull()
      .default(sql`'[]'::jsonb`),
    declarationsJson: jsonb('declarations_json').notNull().default(sql`'{}'::jsonb`),
    minNodeVersion: text('min_node_version'),
    manifestJson: jsonb('manifest_json').notNull(),
    ownerId: text('owner_id'),
    teamId: uuid('team_id').references(() => teams.id, { onDelete: 'set null' }),
    registryId: text('registry_id'),
    externalId: text('external_id'),
    usageCount: integer('usage_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    revision: integer('revision').notNull().default(1),
  },
  (table) => [
    index('idx_studio_templates_owner').on(table.ownerId, table.updatedAt),
    index('idx_studio_templates_team').on(table.teamId, table.updatedAt),
    index('idx_studio_templates_type').on(table.projectType, table.visibility, table.updatedAt),
    index('idx_studio_templates_source').on(table.sourceType, table.updatedAt),
    index('idx_studio_templates_usage').on(table.usageCount, table.updatedAt),
    index('idx_studio_templates_registry').on(table.registryId, table.externalId),
    check(
      'studio_templates_project_type_check',
      sql`project_type in ('web', 'app', 'game', 'server', 'ai', 'custom')`,
    ),
    check(
      'studio_templates_preview_kind_check',
      sql`preview_kind in ('web', 'device-stream', 'window-capture', 'api-console')`,
    ),
    check(
      'studio_templates_source_type_check',
      sql`source_type in ('builtin', 'upload_zip', 'local_project', 'git_repo', 'registry_remote')`,
    ),
    check('studio_templates_visibility_check', sql`visibility in ('private', 'team', 'public')`),
    check(
      'studio_templates_status_check',
      sql`status in ('draft', 'published', 'archived', 'disabled')`,
    ),
  ],
);

/** TAN-11271：Studio 模板版本历史表。 */
export const studioTemplateVersions = pgTable(
  'studio_template_versions',
  {
    id: text('id').primaryKey(),
    templateId: text('template_id')
      .notNull()
      .references(() => studioTemplates.id, { onDelete: 'cascade' }),
    version: text('version').notNull(),
    changelog: text('changelog'),
    sourceType: text('source_type').notNull(),
    sourceJson: jsonb('source_json').notNull(),
    manifestJson: jsonb('manifest_json').notNull(),
    archiveId: text('archive_id'),
    sha256: text('sha256'),
    sizeBytes: integer('size_bytes'),
    fileCount: integer('file_count'),
    createdBy: text('created_by'),
    publishedAt: timestamp('published_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('studio_template_versions_template_version_unique').on(
      table.templateId,
      table.version,
    ),
    index('idx_studio_template_versions_template').on(table.templateId, table.publishedAt),
  ],
);

/** TAN-11271：Studio 用户/团队自定义 DESIGN.md 视觉风格预设表。 */
export const studioDesignPresets = pgTable(
  'studio_design_presets',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    category: text('category').notNull().default('custom'),
    tagsJson: jsonb('tags_json').notNull().default(sql`'[]'::jsonb`),
    themeMode: text('theme_mode').notNull().default('both'),
    sourceType: text('source_type').notNull().default('custom'),
    visibility: text('visibility').notNull().default('private'),
    paletteJson: jsonb('palette_json').notNull(),
    typographyJson: jsonb('typography_json').notNull(),
    previewSwatchesJson: jsonb('preview_swatches_json').notNull().default(sql`'[]'::jsonb`),
    designMarkdown: text('design_markdown').notNull(),
    tailwindThemeCss: text('tailwind_theme_css'),
    author: text('author'),
    version: text('version').notNull().default('1.0.0'),
    ownerId: text('owner_id'),
    teamId: uuid('team_id').references(() => teams.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_studio_design_presets_owner').on(table.ownerId, table.updatedAt),
    index('idx_studio_design_presets_team').on(table.teamId, table.updatedAt),
    index('idx_studio_design_presets_visibility').on(table.visibility, table.updatedAt),
    check('studio_design_presets_theme_mode_check', sql`theme_mode in ('light', 'dark', 'both')`),
    check(
      'studio_design_presets_visibility_check',
      sql`visibility in ('private', 'team', 'public')`,
    ),
  ],
);

export type StudioTemplate = typeof studioTemplates.$inferSelect;
export type StudioTemplateVersion = typeof studioTemplateVersions.$inferSelect;
export type StudioTemplateRegistry = typeof studioTemplateRegistries.$inferSelect;
export type StudioDesignPreset = typeof studioDesignPresets.$inferSelect;
export type StudioAnnotation = typeof studioAnnotations.$inferSelect;
