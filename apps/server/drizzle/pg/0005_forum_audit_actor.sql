-- TAN-11118 返修：审核日志保留操作者快照，用户删除后仍可追溯。
ALTER TABLE forum_moderation_events ADD COLUMN IF NOT EXISTS actor_name TEXT NOT NULL DEFAULT '';

UPDATE forum_moderation_events e
SET actor_name = u.name
FROM users u
WHERE e.actor_id = u.id AND e.actor_name = '';
