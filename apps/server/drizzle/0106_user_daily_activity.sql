-- 每日独立活跃用户流水表：按 Asia/Shanghai 自然日 (YYYY-MM-DD) 落库，
-- 避免单值 last_seen_at / last_login_at 被跨日覆盖导致历史日活偏低。
CREATE TABLE IF NOT EXISTS user_daily_activity (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day_key TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  sources TEXT NOT NULL DEFAULT 'session',
  PRIMARY KEY (user_id, day_key)
);

CREATE INDEX IF NOT EXISTS idx_user_daily_activity_day
  ON user_daily_activity (day_key, user_id);

-- 幂等回填已有历史时间戳（users.last_login_at / sessions / devices）
INSERT INTO user_daily_activity (user_id, day_key, first_seen_at, last_seen_at, sources)
SELECT id, date(datetime(last_login_at, '+8 hours')), last_login_at, last_login_at, 'login'
FROM users
WHERE last_login_at IS NOT NULL
  AND date(datetime(last_login_at, '+8 hours')) IS NOT NULL
ON CONFLICT(user_id, day_key) DO UPDATE SET
  first_seen_at = MIN(user_daily_activity.first_seen_at, excluded.first_seen_at),
  last_seen_at = MAX(user_daily_activity.last_seen_at, excluded.last_seen_at);

INSERT INTO user_daily_activity (user_id, day_key, first_seen_at, last_seen_at, sources)
SELECT s.user_id, date(datetime(s.created_at, '+8 hours')), MIN(s.created_at), MAX(s.created_at), 'session'
FROM sessions s
JOIN users u ON u.id = s.user_id
WHERE s.created_at IS NOT NULL
  AND date(datetime(s.created_at, '+8 hours')) IS NOT NULL
GROUP BY s.user_id, date(datetime(s.created_at, '+8 hours'))
ON CONFLICT(user_id, day_key) DO UPDATE SET
  first_seen_at = MIN(user_daily_activity.first_seen_at, excluded.first_seen_at),
  last_seen_at = MAX(user_daily_activity.last_seen_at, excluded.last_seen_at);

INSERT INTO user_daily_activity (user_id, day_key, first_seen_at, last_seen_at, sources)
SELECT s.user_id, date(datetime(s.last_seen_at, '+8 hours')), MIN(s.last_seen_at), MAX(s.last_seen_at), 'session'
FROM sessions s
JOIN users u ON u.id = s.user_id
WHERE s.last_seen_at IS NOT NULL
  AND date(datetime(s.last_seen_at, '+8 hours')) IS NOT NULL
GROUP BY s.user_id, date(datetime(s.last_seen_at, '+8 hours'))
ON CONFLICT(user_id, day_key) DO UPDATE SET
  first_seen_at = MIN(user_daily_activity.first_seen_at, excluded.first_seen_at),
  last_seen_at = MAX(user_daily_activity.last_seen_at, excluded.last_seen_at);

INSERT INTO user_daily_activity (user_id, day_key, first_seen_at, last_seen_at, sources)
SELECT d.owner_id, date(datetime(d.last_seen_at, '+8 hours')), MIN(d.last_seen_at), MAX(d.last_seen_at), 'device'
FROM devices d
JOIN users u ON u.id = d.owner_id
WHERE d.owner_id IS NOT NULL
  AND d.revoked_at IS NULL
  AND d.last_seen_at IS NOT NULL
  AND date(datetime(d.last_seen_at, '+8 hours')) IS NOT NULL
GROUP BY d.owner_id, date(datetime(d.last_seen_at, '+8 hours'))
ON CONFLICT(user_id, day_key) DO UPDATE SET
  first_seen_at = MIN(user_daily_activity.first_seen_at, excluded.first_seen_at),
  last_seen_at = MAX(user_daily_activity.last_seen_at, excluded.last_seen_at);
