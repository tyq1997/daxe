-- TAN-11029：跨平台派单、执行及结果回写
--
-- 记录每条派单的「指派来源」，让失败重派能区分两类指派：
--   assignee / project  —— 人或项目设定的指派，调度器不得改写；
--   label / all / schedule —— 调度器自动匹配出来的，失败退避后允许换执行者。
-- 历史行留空（NULL），按保守语义处理：视为不可换人。

ALTER TABLE dispatch_jobs ADD COLUMN assignment_source TEXT;

CREATE INDEX IF NOT EXISTS idx_dispatch_jobs_source ON dispatch_jobs (assignment_source, state);
