-- Idempotency keys for order-submitting (write) operations.
-- A retried write that carries the same key returns the original result instead
-- of booking a second order. The scaffold runs in-memory; apply this when wiring
-- real persistence. See src/execution/idempotency.ts.

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key         TEXT PRIMARY KEY,
  client_id   TEXT NOT NULL,
  login       BIGINT,
  tool        TEXT NOT NULL,
  result      JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idempotency_keys_client_idx ON idempotency_keys (client_id, created_at);
