INSERT INTO agents (id, version, kind, manifest)
VALUES (
  'r5-human-handoff',
  '1.0.0',
  'builtin',
  '{
    "id": "r5-human-handoff",
    "version": "1.0.0",
    "kind": "builtin",
    "name": {
      "en": "Human Handoff",
      "ar": "التحويل إلى موظف"
    },
    "description": {
      "en": "Routes customer conversations to the store inbox for a human response.",
      "ar": "يوجه محادثات العملاء إلى صندوق وارد المتجر للرد من موظف."
    },
    "triggers": [
      {
        "event": "whatsapp.message",
        "filter": {
          "intent": "talk_to_human"
        }
      }
    ],
    "tools": [
      "whatsapp.text.send"
    ],
    "channels": [
      "whatsapp"
    ],
    "config_schema": {
      "staffPhone": {
        "type": "string",
        "required": false
      }
    }
  }'::jsonb
)
ON CONFLICT (id, version) DO NOTHING;

INSERT INTO store_agents (store_id, agent_id, agent_version, enabled)
SELECT id, 'r5-human-handoff', '1.0.0', false
FROM stores
ON CONFLICT (store_id, agent_id) DO NOTHING;

UPDATE action_requests
SET agent_id = 'r5-human-handoff'
WHERE agent_id = 'human-handoff-agent';

CREATE TABLE IF NOT EXISTS conversations (
  id BIGSERIAL PRIMARY KEY,
  store_id BIGINT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  customer_phone_enc TEXT NOT NULL,
  customer_phone_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, store_id),
  UNIQUE (store_id, customer_phone_hash)
);

CREATE TABLE IF NOT EXISTS handoffs (
  id BIGSERIAL PRIMARY KEY,
  store_id BIGINT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  conversation_id BIGINT NOT NULL,
  source_message_id TEXT NOT NULL,
  reason_enc TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'assigned', 'resolved')),
  claimed_by TEXT,
  claimed_at TIMESTAMPTZ,
  resolved_by TEXT,
  resolved_at TIMESTAMPTZ,
  notification_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (notification_status IN ('pending', 'claimed', 'sent', 'skipped', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (conversation_id, store_id) REFERENCES conversations(id, store_id) ON DELETE CASCADE,
  UNIQUE (store_id, source_message_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS handoffs_one_open_per_conversation_idx
  ON handoffs (conversation_id)
  WHERE status IN ('pending', 'assigned');
CREATE INDEX IF NOT EXISTS handoffs_store_status_updated_idx
  ON handoffs (store_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS conversation_messages (
  id BIGSERIAL PRIMARY KEY,
  store_id BIGINT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  conversation_id BIGINT NOT NULL,
  provider_message_id TEXT,
  idempotency_key TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  sender TEXT NOT NULL CHECK (sender IN ('customer', 'bot', 'staff', 'system')),
  message_type TEXT NOT NULL CHECK (message_type IN ('text', 'voice', 'system')),
  body_enc TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('received', 'reserved', 'sent', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (conversation_id, store_id) REFERENCES conversations(id, store_id) ON DELETE CASCADE,
  UNIQUE (store_id, idempotency_key)
);

CREATE UNIQUE INDEX IF NOT EXISTS conversation_messages_provider_id_idx
  ON conversation_messages (store_id, provider_message_id)
  WHERE provider_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS conversation_messages_thread_idx
  ON conversation_messages (store_id, conversation_id, created_at, id);
