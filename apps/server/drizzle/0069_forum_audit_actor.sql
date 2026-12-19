-- TAN-11118 返修：审核日志必须保留操作者快照。
-- forum_moderation_events.actor_id 仍外键到 users；用户删除后 id 会置空，
-- 因此新增 actor_name 快照列并在升级时尽量回填，避免审计 actor 丢失。
ALTER TABLE forum_moderation_events ADD COLUMN actor_name TEXT NOT NULL DEFAULT '';

UPDATE forum_moderation_events
SET actor_name = COALESCE((SELECT name FROM users WHERE users.id = forum_moderation_events.actor_id), '')
WHERE actor_name = '';
