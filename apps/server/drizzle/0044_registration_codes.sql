CREATE TABLE IF NOT EXISTS registration_codes (
  email TEXT PRIMARY KEY,
  challenge_id TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  resend_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);
