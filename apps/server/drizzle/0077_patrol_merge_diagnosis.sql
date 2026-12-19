-- TAN-11161：合并验证失败的基线诊断与去重修复记录。
-- 诊断按 仓库 + 基线 SHA + 环境 唯一；同一仓库的同类基线错误只保留一条修复记录。
CREATE TABLE automation_patrol_merge_diagnoses (
  repository_key TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  environment_key TEXT NOT NULL,
  outcome TEXT NOT NULL,
  command TEXT NOT NULL,
  test_names TEXT NOT NULL,
  errors TEXT NOT NULL,
  evidence TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY (repository_key, base_sha, environment_key)
);

CREATE TABLE automation_patrol_baseline_issues (
  id TEXT PRIMARY KEY,
  repository_key TEXT NOT NULL,
  signature TEXT NOT NULL,
  test_names TEXT NOT NULL,
  error TEXT NOT NULL,
  status TEXT NOT NULL,
  occurrences INTEGER NOT NULL DEFAULT 1,
  first_base_sha TEXT NOT NULL,
  last_base_sha TEXT NOT NULL,
  resolved_sha TEXT,
  affected TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (repository_key, signature)
);

CREATE INDEX automation_patrol_baseline_issues_open
  ON automation_patrol_baseline_issues(repository_key, status);
