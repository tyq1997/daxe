-- TAN-11017：项目概览清单项与可持久化资源。
-- 设计边界：
--   1. 清单项 ≠ 正式事项。清单项只属于项目概览，不写 issues 表、不分配 DCL 编号、
--      没有工作流状态/负责人/团队；正式事项仍由 issues 表与 /api/issues 管理。
--   2. 资源 = 对「Daxe 知识库已有文档」的引用，或用户登记的外部链接。
--      kb_document_id 故意不加外键、不拷贝正文：移除链接只删本表一行，
--      kb_sources / kb_documents 原文档保持不动；源文档被知识库删除时状态降级为失效。
--   3. 两类子资源都带 version 乐观锁，协作者并发更新以 409 冲突显式反馈。

CREATE TABLE IF NOT EXISTS project_checklist_items (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  is_done INTEGER NOT NULL DEFAULT 0 CHECK (is_done IN (0, 1)),
  position INTEGER NOT NULL DEFAULT 0,
  created_by_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1)
);
CREATE INDEX IF NOT EXISTS idx_project_checklist_project
  ON project_checklist_items (project_id, position);

CREATE TABLE IF NOT EXISTS project_resources (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('kb_document', 'external_link')),
  title TEXT NOT NULL,
  url TEXT,
  kb_document_id TEXT,
  -- 源文件路径快照：即使源文档后来被删除，概览仍能说明它来自哪里。
  kb_source_path TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  created_by_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  CHECK (
    (kind = 'external_link' AND url IS NOT NULL AND kb_document_id IS NULL)
    OR (kind = 'kb_document' AND kb_document_id IS NOT NULL AND url IS NULL)
  )
);
CREATE INDEX IF NOT EXISTS idx_project_resources_project
  ON project_resources (project_id, position);
CREATE INDEX IF NOT EXISTS idx_project_resources_document
  ON project_resources (kb_document_id);
