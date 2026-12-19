-- TAN-11024: agent platform selector; old rows derive platform_id from adapter_type.
ALTER TABLE agents ADD COLUMN platform_id TEXT;
ALTER TABLE agents ADD COLUMN connection_state TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE agents ADD COLUMN capabilities_snapshot TEXT NOT NULL DEFAULT '{}';
