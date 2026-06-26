-- Token + audit schema for the Supabase-backed store.
-- The scaffold runs in-memory; apply this when wiring real persistence.

CREATE TABLE IF NOT EXISTS ai_tokens (
  token        TEXT PRIMARY KEY,
  client_id    TEXT NOT NULL,
  login        BIGINT NOT NULL,
  scope        TEXT NOT NULL DEFAULT 'read' CHECK (scope IN ('read','read_write')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked      BOOLEAN NOT NULL DEFAULT false,
  revoked_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS ai_tokens_client_idx ON ai_tokens (client_id);

CREATE TABLE IF NOT EXISTS audit_log (
  id         BIGSERIAL PRIMARY KEY,
  ts         TIMESTAMPTZ NOT NULL DEFAULT now(),
  client_id  TEXT,
  login      BIGINT,
  tool       TEXT NOT NULL,
  args       JSONB,
  status     TEXT NOT NULL CHECK (status IN ('ok','denied','error')),
  detail     TEXT
);
CREATE INDEX IF NOT EXISTS audit_log_client_idx ON audit_log (client_id, ts);
