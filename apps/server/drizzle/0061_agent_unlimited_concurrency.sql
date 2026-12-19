-- The legacy count has a NOT NULL/1–16 constraint. Keep existing limits and
-- represent the absence of a limit separately for newly registered agents.
ALTER TABLE agents ADD COLUMN unlimited_concurrency INTEGER NOT NULL DEFAULT 0
  CHECK (unlimited_concurrency IN (0, 1));
