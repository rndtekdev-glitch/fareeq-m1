-- Fareeq schema draft (P1). Tested on PostgreSQL 16.
-- In P2 this file is split into numbered migrations under code/packages/db/migrations/.
-- Columns ending in _enc hold AES-256-GCM ciphertext (bytea). Columns ending in _hash
-- hold HMAC-SHA256 of a normalised value, so we can look things up without decrypting.

CREATE EXTENSION IF NOT EXISTS pgcrypto;   -- for gen_random_uuid()

-- ---------- Stores and tokens ----------
CREATE TABLE stores (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  salla_merchant_id  bigint NOT NULL UNIQUE,          -- top-level "merchant" in Salla webhooks
  name               text,
  status             text NOT NULL DEFAULT 'installed'
                     CHECK (status IN ('installed','needs_reauth','paused','uninstalled','deleted')),
  plan               text NOT NULL DEFAULT 'trial'
                     CHECK (plan IN ('trial','cod_lite','growth','pro','premium')),
  trial_ends_at      timestamptz,
  timezone           text NOT NULL DEFAULT 'Asia/Riyadh',
  locale             text NOT NULL DEFAULT 'ar' CHECK (locale IN ('ar','en')),
  granted_scopes     text[] NOT NULL DEFAULT '{}',
  kill_switch        boolean NOT NULL DEFAULT false,
  installed_at       timestamptz NOT NULL DEFAULT now(),
  uninstalled_at     timestamptz,
  delete_data_after  timestamptz,                     -- set on uninstall (retention window)
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE store_tokens (
  store_id           uuid PRIMARY KEY REFERENCES stores(id) ON DELETE CASCADE,
  access_token_enc   bytea NOT NULL,
  refresh_token_enc  bytea NOT NULL,
  expires_at         timestamptz NOT NULL,            -- from Salla "expires" unix timestamp
  scope              text,
  version            integer NOT NULL DEFAULT 1,      -- +1 on every refresh
  last_refreshed_at  timestamptz,
  last_error         text,
  key_id             text NOT NULL                    -- which encryption key was used
);

CREATE TABLE store_channels (                          -- e.g. the store's WhatsApp number
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id           uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  channel            text NOT NULL CHECK (channel IN ('whatsapp','voice')),
  provider_account_id text,                            -- WABA id / telephony account
  phone_number_id    text,                             -- Meta phone number id
  access_token_enc   bytea,                            -- business token (Tech Provider flow)
  status             text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','disabled')),
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (store_id, channel)
);

CREATE TABLE merchant_contacts (                       -- merchant/staff numbers allowed to command
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id           uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  role               text NOT NULL CHECK (role IN ('owner','staff')),
  phone_enc          bytea NOT NULL,
  phone_hash         bytea NOT NULL,
  can_approve        boolean NOT NULL DEFAULT false,
  verified_at        timestamptz,
  UNIQUE (store_id, phone_hash)
);

-- ---------- Events (webhook intake) ----------
CREATE TABLE webhook_events (
  id                 bigserial PRIMARY KEY,
  source             text NOT NULL CHECK (source IN ('salla','meta','internal')),
  store_id           uuid REFERENCES stores(id) ON DELETE SET NULL,
  salla_merchant_id  bigint,                          -- logged even if store unknown (M1 lesson)
  event_type         text NOT NULL,
  dedupe_key         text NOT NULL,
  payload_enc        bytea NOT NULL,
  received_at        timestamptz NOT NULL DEFAULT now(),
  status             text NOT NULL DEFAULT 'queued'
                     CHECK (status IN ('queued','processing','done','ignored','failed')),
  attempts           integer NOT NULL DEFAULT 0,
  last_error         text,
  processed_at       timestamptz,
  UNIQUE (source, dedupe_key)
);
CREATE INDEX webhook_events_store_time ON webhook_events (store_id, received_at DESC);

-- ---------- Agent catalogue and per-store agents ----------
CREATE TABLE agent_definitions (
  id                 text NOT NULL,
  version            text NOT NULL,
  kind               text NOT NULL CHECK (kind IN ('builtin','template','custom','external')),
  owner_store_id     uuid REFERENCES stores(id) ON DELETE CASCADE,  -- null for RNDTEK agents
  manifest           jsonb NOT NULL,
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('draft','active','retired')),
  created_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, version),
  CHECK ((kind IN ('custom','external')) = (owner_store_id IS NOT NULL))
);

CREATE TABLE store_agents (
  store_id           uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  agent_id           text NOT NULL,
  agent_version      text NOT NULL,
  enabled            boolean NOT NULL DEFAULT false,
  kill_switch        boolean NOT NULL DEFAULT false,
  config             jsonb NOT NULL DEFAULT '{}',
  holdout_pct        smallint NOT NULL DEFAULT 0 CHECK (holdout_pct BETWEEN 0 AND 50),
  limits_override    jsonb,
  updated_by         text,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, agent_id),
  FOREIGN KEY (agent_id, agent_version) REFERENCES agent_definitions(id, version)
);

CREATE TABLE external_agent_endpoints (                 -- L3
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id           uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  agent_id           text NOT NULL,
  url                text NOT NULL CHECK (url LIKE 'https://%'),
  secret_enc         bytea NOT NULL,
  data_fields        text[] NOT NULL DEFAULT '{}',
  consent_id         uuid,                              -- must point to a PDPL consent
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  failure_count      integer NOT NULL DEFAULT 0,
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE merchant_pre_approvals (                   -- policy step 12
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id           uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  agent_id           text NOT NULL,
  tool               text NOT NULL,
  rule               jsonb NOT NULL,                    -- e.g. {"max_discount_pct":5,"min_cart_sar":300}
  created_by         text NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  revoked_at         timestamptz
);

-- ---------- Runs, tool calls, approvals ----------
CREATE TABLE agent_runs (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id           uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  agent_id           text NOT NULL,
  agent_version      text NOT NULL,
  trigger_event_id   bigint REFERENCES webhook_events(id) ON DELETE SET NULL,
  trigger_type       text NOT NULL,
  status             text NOT NULL DEFAULT 'running'
                     CHECK (status IN ('running','succeeded','failed','skipped','killed')),
  started_at         timestamptz NOT NULL DEFAULT now(),
  finished_at        timestamptz,
  llm_input_tokens   integer NOT NULL DEFAULT 0,
  llm_output_tokens  integer NOT NULL DEFAULT 0,
  cost_usd_micros    bigint NOT NULL DEFAULT 0,
  error              text,
  UNIQUE (agent_id, trigger_event_id, store_id)       -- one run per agent per event
);

CREATE TABLE tool_calls (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id             uuid REFERENCES agent_runs(id) ON DELETE CASCADE,
  store_id           uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  tool               text NOT NULL,
  risk               text NOT NULL CHECK (risk IN ('read','low','medium','high','critical')),
  decision           text NOT NULL CHECK (decision IN ('run','approve','refuse')),
  reason             text NOT NULL,
  input_redacted     jsonb NOT NULL,
  output_redacted    jsonb,
  status             text NOT NULL CHECK (status IN ('planned','succeeded','failed','refused','awaiting_approval')),
  idempotency_key    text NOT NULL UNIQUE,
  created_at         timestamptz NOT NULL DEFAULT now(),
  finished_at        timestamptz
);

CREATE TABLE approvals (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id           uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  run_id             uuid REFERENCES agent_runs(id) ON DELETE SET NULL,
  tool_call_id       uuid REFERENCES tool_calls(id) ON DELETE SET NULL,
  agent_id           text NOT NULL,
  tool               text NOT NULL,
  risk               text NOT NULL,
  input_enc          bytea NOT NULL,                    -- exact input to execute after approval
  summary_ar         text NOT NULL,
  summary_en         text NOT NULL,
  status             text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','approved','rejected','expired','executing','executed','failed')),
  requested_at       timestamptz NOT NULL DEFAULT now(),
  expires_at         timestamptz NOT NULL,
  decided_at         timestamptz,
  decided_by         text,
  decided_channel    text CHECK (decided_channel IN ('embedded_page','whatsapp','whatsapp_voice')),
  executed_at        timestamptz,
  result_redacted    jsonb
);
CREATE INDEX approvals_pending ON approvals (store_id, requested_at) WHERE status = 'pending';

-- ---------- Audit log (append-only, hash chain per store) ----------
CREATE TABLE audit_log (
  id                 bigserial PRIMARY KEY,
  store_id           uuid,                              -- null for global ops actions
  at                 timestamptz NOT NULL DEFAULT now(),
  actor_type         text NOT NULL CHECK (actor_type IN ('system','agent','merchant','staff','rndtek','external_agent')),
  actor_id           text,
  action             text NOT NULL,
  target_type        text,
  target_id          text,
  details            jsonb NOT NULL DEFAULT '{}',       -- redacted only
  prev_hash          bytea,
  hash               bytea NOT NULL
);
CREATE INDEX audit_log_store_time ON audit_log (store_id, at DESC);

-- ---------- Shoppers, consent, conversations ----------
CREATE TABLE shoppers (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id           uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  salla_customer_id  bigint,
  first_name_enc     bytea,
  phone_enc          bytea NOT NULL,
  phone_hash         bytea NOT NULL,
  marketing_opt_in_at timestamptz,
  opted_out_at       timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  last_seen_at       timestamptz,
  UNIQUE (store_id, phone_hash)
);

CREATE TABLE consents (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id           uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  subject_type       text NOT NULL CHECK (subject_type IN ('merchant','shopper')),
  subject_id         uuid,
  purpose            text NOT NULL,                     -- e.g. 'external_agent:m-1-bot', 'voice_call', 'marketing'
  granted_at         timestamptz NOT NULL DEFAULT now(),
  withdrawn_at       timestamptz,
  evidence           jsonb NOT NULL DEFAULT '{}'        -- channel, text version shown
);
ALTER TABLE external_agent_endpoints
  ADD CONSTRAINT external_agent_consent_fk FOREIGN KEY (consent_id) REFERENCES consents(id);

CREATE TABLE conversations (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id           uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  shopper_id         uuid REFERENCES shoppers(id) ON DELETE CASCADE,
  merchant_contact_id uuid REFERENCES merchant_contacts(id) ON DELETE CASCADE,
  channel            text NOT NULL CHECK (channel IN ('whatsapp','voice')),
  agent_id           text,
  state              jsonb NOT NULL DEFAULT '{}',
  last_inbound_at    timestamptz,                       -- for the 24-hour service window
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK ((shopper_id IS NULL) <> (merchant_contact_id IS NULL))
);

CREATE TABLE messages (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id           uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  conversation_id    uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  direction          text NOT NULL CHECK (direction IN ('in','out')),
  provider_message_id text UNIQUE,                      -- wamid...
  template_name      text,
  body_enc           bytea,
  status             text CHECK (status IN ('queued','sent','delivered','read','failed','received')),
  created_at         timestamptz NOT NULL DEFAULT now()
);

-- ---------- R1 COD ----------
CREATE TABLE cod_confirmations (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id           uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  salla_order_id     bigint NOT NULL,
  shopper_id         uuid REFERENCES shoppers(id) ON DELETE SET NULL,
  order_total_halalas bigint,                           -- money as integer (1 SAR = 100 halalas)
  state              text NOT NULL DEFAULT 'new'
                     CHECK (state IN ('new','holdout','sent','reminded','confirmed','cancel_requested','no_reply','call_list','closed')),
  in_holdout         boolean NOT NULL DEFAULT false,
  sent_at            timestamptz,
  reminded_at        timestamptz,
  replied_at         timestamptz,
  tagged_at          timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (store_id, salla_order_id)
);

CREATE TABLE call_list_items (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id           uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  source_type        text NOT NULL,                     -- 'cod_confirmation'
  source_id          uuid NOT NULL,
  reason             text NOT NULL,
  status             text NOT NULL DEFAULT 'open' CHECK (status IN ('open','called','resolved','dismissed')),
  outcome            text,
  assigned_to        text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  resolved_at        timestamptz,
  UNIQUE (source_type, source_id)
);

-- ---------- Holdout experiments (R4) ----------
CREATE TABLE experiment_assignments (
  store_id           uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  agent_id           text NOT NULL,
  unit_type          text NOT NULL CHECK (unit_type IN ('order','cart','customer')),
  unit_key           text NOT NULL,                     -- order id / cart id / phone_hash hex
  grp                text NOT NULL CHECK (grp IN ('treatment','holdout')),
  assigned_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, agent_id, unit_type, unit_key)
);

CREATE TABLE attributed_outcomes (
  id                 bigserial PRIMARY KEY,
  store_id           uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  agent_id           text NOT NULL,
  unit_type          text NOT NULL,
  unit_key           text NOT NULL,
  outcome            text NOT NULL,                     -- 'order_placed','delivered','refused'
  revenue_halalas    bigint NOT NULL DEFAULT 0,
  at                 timestamptz NOT NULL DEFAULT now()
);

-- ---------- R3 cross-sell (pair counts only, no customer data) ----------
CREATE TABLE sku_pair_counts (
  store_id           uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  sku_a              text NOT NULL,
  sku_b              text NOT NULL,
  pair_count         integer NOT NULL DEFAULT 0,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, sku_a, sku_b),
  CHECK (sku_a < sku_b)                                 -- store each pair once, sorted
);
CREATE TABLE sku_counts (
  store_id           uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  sku                text NOT NULL,
  order_count        integer NOT NULL DEFAULT 0,
  PRIMARY KEY (store_id, sku)
);
CREATE TABLE processed_orders_r3 (                      -- so a retried webhook is not counted twice
  store_id           uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  salla_order_id     bigint NOT NULL,
  processed_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, salla_order_id)
);

-- ---------- R5 Watchdog ----------
CREATE TABLE store_metrics_hourly (
  store_id           uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  hour_start         timestamptz NOT NULL,
  orders             integer NOT NULL DEFAULT 0,
  revenue_halalas    bigint NOT NULL DEFAULT 0,
  cod_orders         integer NOT NULL DEFAULT 0,
  cancellations      integer NOT NULL DEFAULT 0,
  failed_payments    integer NOT NULL DEFAULT 0,
  low_reviews        integer NOT NULL DEFAULT 0,
  PRIMARY KEY (store_id, hour_start)
);
CREATE TABLE watchdog_alerts (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id           uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  alert_type         text NOT NULL,
  severity           text NOT NULL CHECK (severity IN ('info','warning','critical')),
  facts              jsonb NOT NULL,                    -- numbers that triggered it
  explanation_ar     text,
  explanation_en     text,
  status             text NOT NULL DEFAULT 'open' CHECK (status IN ('open','sent','digested','suppressed','useful','not_useful')),
  cooldown_until     timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX watchdog_alerts_type ON watchdog_alerts (store_id, alert_type, created_at DESC);

-- ---------- Usage and cost ----------
CREATE TABLE usage_daily (
  store_id           uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  agent_id           text NOT NULL,
  day                date NOT NULL,
  llm_input_tokens   bigint NOT NULL DEFAULT 0,
  llm_output_tokens  bigint NOT NULL DEFAULT 0,
  llm_cost_usd_micros bigint NOT NULL DEFAULT 0,
  wa_messages        integer NOT NULL DEFAULT 0,
  voice_seconds      integer NOT NULL DEFAULT 0,
  tool_calls         integer NOT NULL DEFAULT 0,
  confirmed_cod      integer NOT NULL DEFAULT 0,        -- billing unit for COD Lite
  PRIMARY KEY (store_id, agent_id, day)
);

-- ---------- Embedded Page sessions ----------
CREATE TABLE embedded_sessions (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id           uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  salla_user_id      bigint NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  expires_at         timestamptz NOT NULL
);

-- ---------- Global ops ----------
CREATE TABLE ops_flags (
  key                text PRIMARY KEY,                  -- e.g. 'global_kill_switch'
  value              jsonb NOT NULL,
  updated_by         text NOT NULL,
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE data_deletion_jobs (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id           uuid NOT NULL,                     -- no FK: the store row is deleted at the end
  reason             text NOT NULL CHECK (reason IN ('uninstall','merchant_request','shopper_request')),
  shopper_phone_hash bytea,
  due_at             timestamptz NOT NULL,
  status             text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','running','done','failed')),
  finished_at        timestamptz,
  report             jsonb
);

-- ---------- Audit log protection ----------
-- The app connects as fareeq_app. It may add audit rows but never change or delete them.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fareeq_app') THEN
    CREATE ROLE fareeq_app NOLOGIN;
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO fareeq_app;
REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM fareeq_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO fareeq_app;
