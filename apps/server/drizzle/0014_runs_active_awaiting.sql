-- TAN-9848 返工：把「待审批」也算作活跃 run
--
-- 0010 的 partial unique index 只覆盖 queued/running，导致同一 issue
-- 可以同时创建 pending 审批的 run（awaiting_approval），绕过「一个 issue 一个活跃 run」。
-- SQLite 不支持修改 partial index 的 WHERE，先删再建。

DROP INDEX IF EXISTS runs_one_active_per_issue;

CREATE UNIQUE INDEX IF NOT EXISTS runs_one_active_per_issue
  ON runs (issue_id)
  WHERE status IN ('queued', 'running', 'awaiting_approval');