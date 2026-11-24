-- Fareeq R1 / M1 schema. Every business table carries store_id (multi-tenant).
-- Row-level security policies are added in M2 together with the merchant UI.

CREATE TABLE IF NOT EXISTS schema_migrations (
  name TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS stores (
  id BIGSERIAL PRIMARY KEY,
  salla_merchant_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active',          -- active | needs_reauth | uninstalled
  installed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  uninstalled_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS store_tokens (
  store_id BIGINT PRIMARY KEY REFERENCES stores(id) ON DELETE CASCADE,
  access_token_enc TEXT NOT NULL,
  refresh_token_enc TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS webhook_events (
  id BIGSERIAL PRIMARY KEY,
  source TEXT NOT NULL,                           -- salla | meta
  idempotency_key TEXT NOT NULL UNIQUE,
  event TEXT NOT NULL,
  merchant_id TEXT,
  payload_enc TEXT NOT NULL,                      -- encrypted raw JSON (contains personal data)
  status TEXT NOT NULL DEFAULT 'received',        -- received | processed | ignored | failed
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS webhook_events_received_idx ON webhook_events (received_at);

CREATE TABLE IF NOT EXISTS cod_flows (
  id BIGSERIAL PRIMARY KEY,
  store_id BIGINT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  salla_order_id TEXT NOT NULL,
  order_ref TEXT,
  total_amount NUMERIC(12,2),
  currency TEXT,
  state TEXT NOT NULL,                            -- see src/cod/stateMachine.ts
  phone_enc TEXT,
  phone_hash TEXT,
  first_name_enc TEXT,
  wa_message_id TEXT,
  delete_after TIMESTAMPTZ,                       -- PDPL deletion (M4 job)
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at TIMESTAMPTZ,
  UNIQUE (store_id, salla_order_id)
);
CREATE INDEX IF NOT EXISTS cod_flows_phone_idx ON cod_flows (phone_hash);

CREATE TABLE IF NOT EXISTS audit_log (
  id BIGSERIAL PRIMARY KEY,
  store_id BIGINT REFERENCES stores(id) ON DELETE CASCADE,
  actor TEXT NOT NULL,                            -- agent | system | user
  action TEXT NOT NULL,
  target TEXT,
  result TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
