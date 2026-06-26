-- Claim-before-execute hardening for idempotency_keys.
--
-- Adds a lifecycle state so a key can be CLAIMED ('pending') BEFORE the write
-- executes; the claim winner then marks it 'completed' with the result. This
-- closes the concurrency window where two same-key calls could both execute.
-- See src/execution/idempotency.ts. Idempotent / safe to re-run.

ALTER TABLE idempotency_keys
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'completed'
    CHECK (status IN ('pending', 'completed'));

ALTER TABLE idempotency_keys
  ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;

-- A pending claim is inserted before its result exists, so result must be
-- nullable. Existing rows (created under 002) already hold a result and default
-- to status 'completed', which is correct for them.
ALTER TABLE idempotency_keys ALTER COLUMN result DROP NOT NULL;
