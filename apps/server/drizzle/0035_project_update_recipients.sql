-- TAN-11020 返修：该字段只保存发布时选定的通知对象，不表示通知已投递。
-- 重命名避免与 inbox_items 的真实投递回执混淆。
ALTER TABLE project_updates RENAME COLUMN notified_user_ids TO selected_recipient_ids;
