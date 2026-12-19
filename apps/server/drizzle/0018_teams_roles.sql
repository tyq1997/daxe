-- TAN-9889 / M7-2：团队、成员、角色与邀请
--
-- - memberships：团队成员与角色（owner/admin/member/viewer），复合主键 (team_id, user_id)；
-- - team_invites：邀请 token 只存 sha256，一次性、可撤销、可过期；
-- - 审计写 activities（issue_id 为 NULL，metadata 带 teamId/action）。

CREATE TABLE memberships (
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member',
  invited_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (team_id, user_id)
);
CREATE INDEX idx_memberships_user ON memberships (user_id);
CREATE INDEX idx_memberships_team_role ON memberships (team_id, role);

CREATE TABLE team_invites (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  token_hash TEXT NOT NULL,
  invited_by TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  accepted_at TEXT,
  accepted_by TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_team_invites_token ON team_invites (token_hash);
CREATE INDEX idx_team_invites_team ON team_invites (team_id, email);
CREATE INDEX idx_team_invites_email ON team_invites (email);