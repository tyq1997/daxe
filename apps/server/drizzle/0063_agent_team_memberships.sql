CREATE TABLE agent_team_memberships (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  PRIMARY KEY (agent_id, team_id)
);
CREATE INDEX idx_agent_team_memberships_team ON agent_team_memberships (team_id, agent_id);
