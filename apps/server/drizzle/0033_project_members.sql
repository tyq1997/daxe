-- TAN-11014：项目人类成员独立持久化，与 project_agents（Agent 成员池）分开。
CREATE TABLE IF NOT EXISTS project_members (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_project_members_user ON project_members (user_id, project_id);

-- 旧库升级：既有负责人视为项目成员，避免升级后负责人不在成员列表。
INSERT OR IGNORE INTO project_members (project_id, user_id, created_at)
SELECT p.id, p.lead_id, p.created_at
  FROM projects p
 WHERE p.lead_id IS NOT NULL
   AND EXISTS (SELECT 1 FROM users u WHERE u.id = p.lead_id);

-- 离队：仅当用户退出的团队确实关联该项目（参与团队，或旧工作区项目的 team_id），
-- 且退出后用户不再属于项目任何参与团队时，才撤销项目成员身份与负责人。
CREATE TRIGGER IF NOT EXISTS trg_project_member_leave_team
AFTER DELETE ON memberships
BEGIN
  DELETE FROM project_members
   WHERE user_id = OLD.user_id
     AND (
       EXISTS (
         SELECT 1 FROM project_teams pt
          WHERE pt.project_id = project_members.project_id
            AND pt.team_id = OLD.team_id
       )
       OR EXISTS (
         SELECT 1 FROM projects p
          WHERE p.id = project_members.project_id
            AND p.team_id = OLD.team_id
            AND NOT EXISTS (SELECT 1 FROM project_teams pt2 WHERE pt2.project_id = p.id)
       )
     )
     AND NOT EXISTS (
       SELECT 1 FROM memberships m
         JOIN project_teams pt ON pt.team_id = m.team_id
        WHERE m.user_id = OLD.user_id
          AND pt.project_id = project_members.project_id
     )
     AND NOT EXISTS (
       SELECT 1 FROM projects p
         JOIN memberships m ON m.team_id = p.team_id
        WHERE p.id = project_members.project_id
          AND m.user_id = OLD.user_id
          AND NOT EXISTS (SELECT 1 FROM project_teams pt2 WHERE pt2.project_id = p.id)
     );

  UPDATE projects
     SET lead_id = NULL,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
         version = version + 1
   WHERE lead_id = OLD.user_id
     AND (
       EXISTS (
         SELECT 1 FROM project_teams pt
          WHERE pt.project_id = projects.id
            AND pt.team_id = OLD.team_id
       )
       OR (projects.team_id = OLD.team_id
           AND NOT EXISTS (SELECT 1 FROM project_teams pt2 WHERE pt2.project_id = projects.id))
     )
     AND NOT EXISTS (
       SELECT 1 FROM memberships m
         JOIN project_teams pt ON pt.team_id = m.team_id
        WHERE m.user_id = OLD.user_id
          AND pt.project_id = projects.id
     )
     AND NOT EXISTS (
       SELECT 1 FROM memberships m
        WHERE m.user_id = OLD.user_id
          AND m.team_id = projects.team_id
          AND NOT EXISTS (SELECT 1 FROM project_teams pt2 WHERE pt2.project_id = projects.id)
     );
END;
