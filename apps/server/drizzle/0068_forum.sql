-- TAN-11118 / F01：Daxe 技术论坛数据模型、板块种子与访问边界。
-- 纯增量迁移：不修改 0001–0067，旧库（已有账号/团队/事项等）原样保留。
-- 所有 DDL 均使用 IF NOT EXISTS；板块种子使用 ON CONFLICT DO NOTHING，
-- 因此同一文件重复执行（或空库重建）不会破坏已有板块配置。

CREATE TABLE IF NOT EXISTS forum_boards (
  slug TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  posting_tip TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL DEFAULT 0,
  announce_only INTEGER NOT NULL DEFAULT 0 CHECK (announce_only IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_forum_boards_position ON forum_boards(position, slug);

-- 设计稿冻结的 8 个稳定 slug；名称/说明/发帖提示来自 docs/forum-design/README.md。
-- daxe 板块用于公告：announce_only=1，发帖角色由服务端单独校验。
INSERT INTO forum_boards (slug, name, description, posting_tip, position, announce_only) VALUES
  ('start', '入门与问答', 'AI 工具入门、问题求助', '目标、环境、已尝试的方法、期望结果', 1, 0),
  ('practice', 'AI 应用实战', '编程、办公、内容制作、数据分析', '场景、步骤、成本、效果', 2, 0),
  ('agent', '智能体与自动化', '调度、执行、审核、任务编排', 'Agent、触发条件、异常与验收', 3, 0),
  ('models', '模型与推理', '模型选择、推理档位、成本与速度', '模型版本、同一输入、档位、耗时和通过率', 4, 0),
  ('mcp', 'MCP 与工具集成', '工具连接、接口、权限与排错', '客户端、连接方式、预期权限、脱敏错误', 5, 0),
  ('memory', '记忆与知识库', 'Honcho、项目记忆、检索和 RAG', '记忆范围、数据源、检索与更新方式', 6, 0),
  ('share', '作品与工作流', '工作流、提示词、作品和可复用模板', '使用说明、依赖、许可、公开示例', 7, 0),
  ('daxe', 'Daxe 交流与公告', '产品用法、建议、版本公告', 'Daxe 版本及操作路径。公告由有权限的人员发布', 8, 1)
ON CONFLICT(slug) DO NOTHING;

-- 主题：ref 是对外稳定引用（公开链接/跨端深链），id 是内部 UUID。
-- status 表示公开投影状态；review_status 单独表示审核流状态，
-- 因此已发布主题在“新稿待审/被退回”期间仍保持旧 published 投影可见。
CREATE TABLE IF NOT EXISTS forum_topics (
  id TEXT PRIMARY KEY,
  ref TEXT NOT NULL,
  board_slug TEXT NOT NULL REFERENCES forum_boards(slug) ON DELETE RESTRICT,
  author_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  author_name TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'hidden')),
  review_status TEXT NOT NULL DEFAULT 'none' CHECK (review_status IN ('none', 'pending', 'rejected')),
  title TEXT NOT NULL DEFAULT '',
  excerpt TEXT NOT NULL DEFAULT '',
  current_revision_id TEXT,
  published_revision_id TEXT,
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
  solved INTEGER NOT NULL DEFAULT 0 CHECK (solved IN (0, 1)),
  reply_count INTEGER NOT NULL DEFAULT 0,
  last_activity_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  published_at TEXT,
  deleted_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS forum_topics_ref_unique ON forum_topics(ref);
CREATE INDEX IF NOT EXISTS idx_forum_topics_public
  ON forum_topics(status, deleted_at, pinned, last_activity_at);
CREATE INDEX IF NOT EXISTS idx_forum_topics_author
  ON forum_topics(author_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_forum_topics_board
  ON forum_topics(board_slug, status, last_activity_at);
CREATE INDEX IF NOT EXISTS idx_forum_topics_review
  ON forum_topics(review_status, updated_at);

-- 主题版本：每次发布/重提都保留历史；已发布版本不会被覆盖。
-- 每主题最多一个 pending、一个 published（部分唯一索引 + 事务内原子切换）。
CREATE TABLE IF NOT EXISTS forum_topic_revisions (
  id TEXT PRIMARY KEY,
  topic_id TEXT NOT NULL REFERENCES forum_topics(id) ON DELETE CASCADE,
  revision_no INTEGER NOT NULL,
  title TEXT NOT NULL,
  body_md TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'pending', 'published', 'rejected', 'archived')),
  rejection_reason TEXT,
  reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  submitted_at TEXT,
  reviewed_at TEXT,
  published_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS forum_topic_revisions_topic_no_unique
  ON forum_topic_revisions(topic_id, revision_no);
CREATE UNIQUE INDEX IF NOT EXISTS forum_topic_revisions_one_pending
  ON forum_topic_revisions(topic_id) WHERE status = 'pending';
CREATE UNIQUE INDEX IF NOT EXISTS forum_topic_revisions_one_published
  ON forum_topic_revisions(topic_id) WHERE status = 'published';
CREATE INDEX IF NOT EXISTS idx_forum_topic_revisions_status
  ON forum_topic_revisions(status, submitted_at);
CREATE INDEX IF NOT EXISTS idx_forum_topic_revisions_topic
  ON forum_topic_revisions(topic_id, revision_no DESC);

-- 回复：parent_reply_id 支持一层引用；删除父回复时子回复保留但父引用置空。
CREATE TABLE IF NOT EXISTS forum_replies (
  id TEXT PRIMARY KEY,
  topic_id TEXT NOT NULL REFERENCES forum_topics(id) ON DELETE CASCADE,
  parent_reply_id TEXT REFERENCES forum_replies(id) ON DELETE SET NULL,
  author_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  author_name TEXT NOT NULL DEFAULT '',
  body_md TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'published'
    CHECK (status IN ('published', 'hidden', 'deleted')),
  reaction_count INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_forum_replies_topic
  ON forum_replies(topic_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_forum_replies_parent
  ON forum_replies(parent_reply_id);
CREATE INDEX IF NOT EXISTS idx_forum_replies_author
  ON forum_replies(author_id, created_at);

-- 点赞：同一用户对同一目标同一类型只允许一条，重复请求由唯一索引保证幂等。
CREATE TABLE IF NOT EXISTS forum_reactions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL CHECK (target_type IN ('topic', 'reply')),
  target_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'like' CHECK (kind IN ('like')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS forum_reactions_target_unique
  ON forum_reactions(user_id, target_type, target_id, kind);
CREATE INDEX IF NOT EXISTS idx_forum_reactions_target
  ON forum_reactions(target_type, target_id, kind);

-- 举报：同一举报人对同一目标最多保留一条 open 记录，避免重复刷单。
CREATE TABLE IF NOT EXISTS forum_reports (
  id TEXT PRIMARY KEY,
  reporter_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('topic', 'reply')),
  target_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'resolved', 'dismissed')),
  resolution TEXT,
  handled_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  handled_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS forum_reports_one_open
  ON forum_reports(reporter_id, target_type, target_id) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS idx_forum_reports_status
  ON forum_reports(status, created_at);
CREATE INDEX IF NOT EXISTS idx_forum_reports_target
  ON forum_reports(target_type, target_id);

-- 附件引用：只保存对象存储 key 与校验信息，不保存文件内容。
-- staged 文件不可公开下载；公开状态必须与 revision/topic 可见性同步（F06 接入下载路由）。
CREATE TABLE IF NOT EXISTS forum_media_refs (
  id TEXT PRIMARY KEY,
  topic_id TEXT REFERENCES forum_topics(id) ON DELETE SET NULL,
  revision_id TEXT REFERENCES forum_topic_revisions(id) ON DELETE SET NULL,
  uploader_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  kind TEXT NOT NULL DEFAULT 'file' CHECK (kind IN ('image', 'file')),
  storage_key TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT '',
  byte_size INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL DEFAULT '',
  width INTEGER,
  height INTEGER,
  status TEXT NOT NULL DEFAULT 'staged'
    CHECK (status IN ('staged', 'published', 'rejected', 'removed')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS forum_media_refs_storage_key_unique
  ON forum_media_refs(storage_key);
CREATE INDEX IF NOT EXISTS idx_forum_media_refs_revision
  ON forum_media_refs(revision_id, status);
CREATE INDEX IF NOT EXISTS idx_forum_media_refs_topic
  ON forum_media_refs(topic_id, status);

-- 审核日志：只记录操作/状态/理由/资源引用，不复制正文。
CREATE TABLE IF NOT EXISTS forum_moderation_events (
  id TEXT PRIMARY KEY,
  actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  reason TEXT NOT NULL DEFAULT '',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_forum_moderation_events_target
  ON forum_moderation_events(target_type, target_id, created_at);
CREATE INDEX IF NOT EXISTS idx_forum_moderation_events_actor
  ON forum_moderation_events(actor_id, created_at);

-- 论坛作用域角色：announcer 只能发公告；moderator 只能审核论坛。
-- 平台 users.role='admin' 视为论坛管理员，但不会反过来让论坛审核员获得主站后台权限。
CREATE TABLE IF NOT EXISTS forum_role_assignments (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('announcer', 'moderator')),
  granted_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (user_id, role)
);
CREATE INDEX IF NOT EXISTS idx_forum_role_assignments_role
  ON forum_role_assignments(role, user_id);
