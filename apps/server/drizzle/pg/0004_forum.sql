-- TAN-11118 / F01：生产 PostgreSQL 论坛数据模型与 8 个稳定板块种子。
-- 增量迁移：线上库已记录 0001–0003，本次只追加 0004；不修改既有表。
-- 重复执行安全：CREATE TABLE/INDEX IF NOT EXISTS，种子 ON CONFLICT DO NOTHING。

CREATE TABLE IF NOT EXISTS forum_boards (
  slug TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  posting_tip TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL DEFAULT 0,
  announce_only BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT forum_boards_announce_only_check CHECK (announce_only IN (false, true))
);
CREATE INDEX IF NOT EXISTS idx_forum_boards_position ON forum_boards (position, slug);

INSERT INTO forum_boards (slug, name, description, posting_tip, position, announce_only) VALUES
  ('start', '入门与问答', 'AI 工具入门、问题求助', '目标、环境、已尝试的方法、期望结果', 1, false),
  ('practice', 'AI 应用实战', '编程、办公、内容制作、数据分析', '场景、步骤、成本、效果', 2, false),
  ('agent', '智能体与自动化', '调度、执行、审核、任务编排', 'Agent、触发条件、异常与验收', 3, false),
  ('models', '模型与推理', '模型选择、推理档位、成本与速度', '模型版本、同一输入、档位、耗时和通过率', 4, false),
  ('mcp', 'MCP 与工具集成', '工具连接、接口、权限与排错', '客户端、连接方式、预期权限、脱敏错误', 5, false),
  ('memory', '记忆与知识库', 'Honcho、项目记忆、检索和 RAG', '记忆范围、数据源、检索与更新方式', 6, false),
  ('share', '作品与工作流', '工作流、提示词、作品和可复用模板', '使用说明、依赖、许可、公开示例', 7, false),
  ('daxe', 'Daxe 交流与公告', '产品用法、建议、版本公告', 'Daxe 版本及操作路径。公告由有权限的人员发布', 8, true)
ON CONFLICT (slug) DO NOTHING;

CREATE TABLE IF NOT EXISTS forum_topics (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ref TEXT NOT NULL,
  board_slug TEXT NOT NULL REFERENCES forum_boards(slug) ON DELETE RESTRICT,
  author_id UUID REFERENCES users(id) ON DELETE SET NULL,
  author_name TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft',
  review_status TEXT NOT NULL DEFAULT 'none',
  title TEXT NOT NULL DEFAULT '',
  excerpt TEXT NOT NULL DEFAULT '',
  current_revision_id UUID,
  published_revision_id UUID,
  pinned BOOLEAN NOT NULL DEFAULT false,
  locked BOOLEAN NOT NULL DEFAULT false,
  solved BOOLEAN NOT NULL DEFAULT false,
  reply_count INTEGER NOT NULL DEFAULT 0,
  last_activity_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at TIMESTAMPTZ,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  version INTEGER NOT NULL DEFAULT 1,
  CONSTRAINT forum_topics_status_check CHECK (status IN ('draft', 'published', 'hidden')),
  CONSTRAINT forum_topics_review_status_check CHECK (review_status IN ('none', 'pending', 'rejected'))
);
CREATE UNIQUE INDEX IF NOT EXISTS forum_topics_ref_unique ON forum_topics (ref);
CREATE INDEX IF NOT EXISTS idx_forum_topics_public
  ON forum_topics (status, deleted_at, pinned, last_activity_at);
CREATE INDEX IF NOT EXISTS idx_forum_topics_author
  ON forum_topics (author_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_forum_topics_board
  ON forum_topics (board_slug, status, last_activity_at);
CREATE INDEX IF NOT EXISTS idx_forum_topics_review
  ON forum_topics (review_status, updated_at);

CREATE TABLE IF NOT EXISTS forum_topic_revisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  topic_id UUID NOT NULL REFERENCES forum_topics(id) ON DELETE CASCADE,
  revision_no INTEGER NOT NULL,
  title TEXT NOT NULL,
  body_md TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  rejection_reason TEXT,
  reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  submitted_at TIMESTAMPTZ,
  reviewed_at TIMESTAMPTZ,
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  version INTEGER NOT NULL DEFAULT 1,
  CONSTRAINT forum_topic_revisions_status_check
    CHECK (status IN ('draft', 'pending', 'published', 'rejected', 'archived'))
);
CREATE UNIQUE INDEX IF NOT EXISTS forum_topic_revisions_topic_no_unique
  ON forum_topic_revisions (topic_id, revision_no);
CREATE UNIQUE INDEX IF NOT EXISTS forum_topic_revisions_one_pending
  ON forum_topic_revisions (topic_id) WHERE status = 'pending';
CREATE UNIQUE INDEX IF NOT EXISTS forum_topic_revisions_one_published
  ON forum_topic_revisions (topic_id) WHERE status = 'published';
CREATE INDEX IF NOT EXISTS idx_forum_topic_revisions_status
  ON forum_topic_revisions (status, submitted_at);
CREATE INDEX IF NOT EXISTS idx_forum_topic_revisions_topic
  ON forum_topic_revisions (topic_id, revision_no DESC);

CREATE TABLE IF NOT EXISTS forum_replies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  topic_id UUID NOT NULL REFERENCES forum_topics(id) ON DELETE CASCADE,
  parent_reply_id UUID REFERENCES forum_replies(id) ON DELETE SET NULL,
  author_id UUID REFERENCES users(id) ON DELETE SET NULL,
  author_name TEXT NOT NULL DEFAULT '',
  body_md TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'published',
  reaction_count INTEGER NOT NULL DEFAULT 0,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  version INTEGER NOT NULL DEFAULT 1,
  CONSTRAINT forum_replies_status_check CHECK (status IN ('published', 'hidden', 'deleted'))
);
CREATE INDEX IF NOT EXISTS idx_forum_replies_topic
  ON forum_replies (topic_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_forum_replies_parent
  ON forum_replies (parent_reply_id);
CREATE INDEX IF NOT EXISTS idx_forum_replies_author
  ON forum_replies (author_id, created_at);

CREATE TABLE IF NOT EXISTS forum_reactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'like',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT forum_reactions_target_type_check CHECK (target_type IN ('topic', 'reply')),
  CONSTRAINT forum_reactions_kind_check CHECK (kind IN ('like'))
);
CREATE UNIQUE INDEX IF NOT EXISTS forum_reactions_target_unique
  ON forum_reactions (user_id, target_type, target_id, kind);
CREATE INDEX IF NOT EXISTS idx_forum_reactions_target
  ON forum_reactions (target_type, target_id, kind);

CREATE TABLE IF NOT EXISTS forum_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  reporter_id UUID REFERENCES users(id) ON DELETE SET NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  resolution TEXT,
  handled_by UUID REFERENCES users(id) ON DELETE SET NULL,
  handled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  version INTEGER NOT NULL DEFAULT 1,
  CONSTRAINT forum_reports_target_type_check CHECK (target_type IN ('topic', 'reply')),
  CONSTRAINT forum_reports_status_check CHECK (status IN ('open', 'resolved', 'dismissed'))
);
CREATE UNIQUE INDEX IF NOT EXISTS forum_reports_one_open
  ON forum_reports (reporter_id, target_type, target_id) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS idx_forum_reports_status
  ON forum_reports (status, created_at);
CREATE INDEX IF NOT EXISTS idx_forum_reports_target
  ON forum_reports (target_type, target_id);

CREATE TABLE IF NOT EXISTS forum_media_refs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  topic_id UUID REFERENCES forum_topics(id) ON DELETE SET NULL,
  revision_id UUID REFERENCES forum_topic_revisions(id) ON DELETE SET NULL,
  uploader_id UUID REFERENCES users(id) ON DELETE SET NULL,
  kind TEXT NOT NULL DEFAULT 'file',
  storage_key TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT '',
  byte_size INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL DEFAULT '',
  width INTEGER,
  height INTEGER,
  status TEXT NOT NULL DEFAULT 'staged',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT forum_media_refs_kind_check CHECK (kind IN ('image', 'file')),
  CONSTRAINT forum_media_refs_status_check CHECK (status IN ('staged', 'published', 'rejected', 'removed')),
  CONSTRAINT forum_media_refs_storage_key_unique UNIQUE (storage_key)
);
CREATE INDEX IF NOT EXISTS idx_forum_media_refs_revision
  ON forum_media_refs (revision_id, status);
CREATE INDEX IF NOT EXISTS idx_forum_media_refs_topic
  ON forum_media_refs (topic_id, status);

CREATE TABLE IF NOT EXISTS forum_moderation_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  reason TEXT NOT NULL DEFAULT '',
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_forum_moderation_events_target
  ON forum_moderation_events (target_type, target_id, created_at);
CREATE INDEX IF NOT EXISTS idx_forum_moderation_events_actor
  ON forum_moderation_events (actor_id, created_at);

CREATE TABLE IF NOT EXISTS forum_role_assignments (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  granted_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, role),
  CONSTRAINT forum_role_assignments_role_check CHECK (role IN ('announcer', 'moderator'))
);
CREATE INDEX IF NOT EXISTS idx_forum_role_assignments_role
  ON forum_role_assignments (role, user_id);
