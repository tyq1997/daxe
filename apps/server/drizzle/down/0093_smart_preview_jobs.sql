-- 回滚 TAN-11187：预览任务表只保存临时结果，删除不影响已建事项。
DROP INDEX IF EXISTS idx_smart_preview_expiry;
DROP INDEX IF EXISTS idx_smart_preview_actor;
DROP INDEX IF EXISTS idx_smart_preview_device_queue;
DROP TABLE IF EXISTS smart_preview_jobs;
