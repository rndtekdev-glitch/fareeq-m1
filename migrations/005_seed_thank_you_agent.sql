INSERT INTO agents (id, version, kind, manifest)
VALUES (
  'l1-thank-you',
  '1.0.0',
  'builtin',
  '{
    "id": "l1-thank-you",
    "version": "1.0.0",
    "kind": "builtin",
    "name": {
      "en": "Post-Delivery Thank You",
      "ar": "رسالة شكر بعد التوصيل"
    },
    "description": {
      "en": "Sends a thank-you after delivery and includes a review request only when a store review link is configured.",
      "ar": "يرسل رسالة شكر بعد التوصيل، ويضيف طلب تقييم فقط عند إعداد رابط التقييم للمتجر."
    },
    "triggers": [
      {
        "event": "salla.order.status.updated",
        "filter": {
          "status": "delivered"
        }
      }
    ],
    "tools": [
      "whatsapp.text.send"
    ],
    "config_schema": {
      "reviewLink": {
        "type": "string",
        "required": false
      }
    }
  }'::jsonb
)
ON CONFLICT (id, version) DO NOTHING;

INSERT INTO store_agents (store_id, agent_id, agent_version, enabled)
SELECT id, 'l1-thank-you', '1.0.0', true
FROM stores
ON CONFLICT (store_id, agent_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS agent_delivery_attempts (
  store_id BIGINT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'claimed' CHECK (status IN ('claimed', 'sent', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, agent_id, order_id)
);
