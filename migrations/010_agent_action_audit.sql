-- Migration 010: one audit row per agent action, also used to count usage limits.
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS tool TEXT;
-- HMAC of the shopper's phone (same as cod_flows.phone_hash). Set only when we message first.
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS shopper_hash TEXT;

CREATE INDEX IF NOT EXISTS audit_log_agent_runs_idx
  ON audit_log (store_id, agent_id, created_at) WHERE decision = 'run';

-- One row per switch, so that turning it off always turns it off.
DELETE FROM kill_switches a USING kill_switches b
WHERE a.scope = b.scope AND COALESCE(a.target_id, '') = COALESCE(b.target_id, '')
  AND (a.is_on, a.updated_at, a.id) < (b.is_on, b.updated_at, b.id);
CREATE UNIQUE INDEX IF NOT EXISTS kill_switches_target_idx
  ON kill_switches (scope, COALESCE(target_id, ''));

-- Orders whose answer has not reached Salla yet.
CREATE INDEX IF NOT EXISTS cod_flows_unsynced_idx ON cod_flows (id)
  WHERE state IN ('confirmed', 'cancel_requested') AND salla_synced_at IS NULL;
