-- 本地/免登录模式：seed 一个不可登录的占位用户 local-user。
--
-- 用途：桌面本地模式下未登录也能创建团队、事项等。团队路由的 actorId 需要
-- 指向 users 表真实行（createTeam 会校验，memberships.user_id 有外键）。
-- local-user 是服务端各处既有的默认 actor（issues/projects/comments/chat）。
--
-- 安全：email 用保留域名 + password_hash 为不可能匹配的占位串，
--       该用户没有有效 password_hash / session，无法通过登录接口获得 JWT。
INSERT OR IGNORE INTO users (id, email, name, password_hash, email_verified, created_at, updated_at)
VALUES (
  'local-user',
  'local-user@invalid.local',
  '本地用户',
  '!local-account-no-login-possible!',
  0,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
);
