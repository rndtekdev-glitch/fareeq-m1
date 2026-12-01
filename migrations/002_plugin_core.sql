-- Migration 002: Plug-in Core (M2)
-- Note: store_id is BIGINT to match existing M1 tables.

CREATE TABLE IF NOT EXISTS agents (
  id TEXT NOT NULL,
  version TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('builtin','template','nocode','external')),
  owner_store_id BIGINT REFERENCES stores(id) ON DELETE CASCADE,
  manifest jsonb NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('draft','active','retired')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id, version)
);

CREATE TABLE IF NOT EXISTS store_agents (
  store_id BIGINT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  agent_version TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT false,
  settings jsonb NOT NULL DEFAULT '{}',
  paused_reason TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, agent_id),
  FOREIGN KEY (agent_id, agent_version) REFERENCES agents(id, version)
);

CREATE TABLE IF NOT EXISTS action_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id BIGINT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  input_enc BYTEA NOT NULL,
  risk TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  idempotency_key TEXT NOT NULL UNIQUE,
  channel TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  executed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS approvals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  action_request_id UUID NOT NULL REFERENCES action_requests(id) ON DELETE CASCADE,
  decision TEXT NOT NULL CHECK (decision IN ('approved','rejected','expired')),
  decided_by TEXT NOT NULL,
  decided_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_usage (
  store_id BIGINT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  month TEXT NOT NULL,
  actions INTEGER NOT NULL DEFAULT 0,
  messages INTEGER NOT NULL DEFAULT 0,
  llm_tokens INTEGER NOT NULL DEFAULT 0,
  voice_seconds INTEGER NOT NULL DEFAULT 0,
  cost_usd_micros BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (store_id, agent_id, month)
);

CREATE TABLE IF NOT EXISTS kill_switches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope TEXT NOT NULL CHECK (scope IN ('global','store','agent')),
  target_id TEXT,
  is_on BOOLEAN NOT NULL DEFAULT true,
  set_by TEXT NOT NULL,
  reason TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS external_clients (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id BIGINT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  client_id TEXT NOT NULL UNIQUE,
  secret_hash TEXT NOT NULL,
  webhook_url TEXT NOT NULL,
  events TEXT[] NOT NULL DEFAULT '{}',
  tools TEXT[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS agent_consents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id BIGINT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  fields TEXT[] NOT NULL,
  version TEXT NOT NULL,
  accepted_by TEXT NOT NULL,
  accepted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS voice_operators (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id BIGINT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  phone_hash TEXT NOT NULL,
  phone_enc BYTEA NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner','staff')),
  verified_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'active'
);

CREATE TABLE IF NOT EXISTS voice_commands (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id BIGINT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  operator_id UUID REFERENCES voice_operators(id) ON DELETE SET NULL,
  transcript_enc BYTEA,
  intent jsonb,
  action_request_id UUID REFERENCES action_requests(id) ON DELETE SET NULL,
  delete_after TIMESTAMPTZ
);

-- Audit log columns addition
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS agent_id TEXT;
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS action_request_id UUID;
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS channel TEXT;
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS decision TEXT;
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS reason TEXT;