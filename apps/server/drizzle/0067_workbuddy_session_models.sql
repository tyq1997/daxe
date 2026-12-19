CREATE TABLE IF NOT EXISTS workbuddy_session_models (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  model TEXT NOT NULL,
  PRIMARY KEY (agent_id, account_id, session_id)
);
