-- Migration 014: Dynamic handoff staff roster per store.
-- Replaces the single per-store notification number with a managed list of
-- staff that the merchant edits from the dashboard. Notifications go to every
-- active staff row; if the list is empty, the handoff notifier falls back to
-- the legacy single number stored under store_agents.settings.staffPhoneEnc.

CREATE TABLE IF NOT EXISTS handoff_staff (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id BIGINT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  name_enc TEXT NOT NULL,
  wa_number_enc TEXT NOT NULL,
  wa_number_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'agent',
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (store_id, wa_number_hash)
);

CREATE INDEX IF NOT EXISTS handoff_staff_store_active_idx
  ON handoff_staff (store_id, is_active, created_at);
