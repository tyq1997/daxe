-- TAN-9870 / M5-4：列表与审计的索引基线（幂等，可重复执行）。
-- 目标：1 万 issue 的分组/排序/筛选走索引，避免全表扫描。

-- 列表默认按团队 + 状态过滤，再按更新时间倒序。
CREATE INDEX IF NOT EXISTS idx_issues_team_state_updated
  ON issues (team_id, state, updated_at DESC);

-- 全局列表（team_id 可为空）按状态/优先级排序。
CREATE INDEX IF NOT EXISTS idx_issues_state_priority_updated
  ON issues (state, priority, updated_at DESC);

-- 归档过滤：列表默认排除 archived_at 非空。
CREATE INDEX IF NOT EXISTS idx_issues_archived_updated
  ON issues (archived_at, updated_at DESC);

-- 按 assignee 过滤（我的 issue）。
CREATE INDEX IF NOT EXISTS idx_issues_assignee
  ON issues (assignee_type, assignee_id);

-- 活动流按 issue + 时间倒序。
CREATE INDEX IF NOT EXISTS idx_activities_issue_created
  ON activities (issue_id, created_at DESC);

-- TAN-11009：「我的事项 → 已创建」与「已订阅」列表反查。
CREATE INDEX IF NOT EXISTS idx_issues_creator
  ON issues (creator_type, creator_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_issue_subscriptions_user
  ON issue_subscriptions (user_id, created_at DESC, issue_id DESC);

-- 标签反查：某标签下有哪些 issue。
CREATE INDEX IF NOT EXISTS idx_issue_labels_label
  ON issue_labels (label_id, issue_id);

-- 运行列表：某 issue 的活跃 run（配合部分唯一索引）。
CREATE INDEX IF NOT EXISTS idx_runs_issue_status
  ON runs (issue_id, status);