-- Migration 007: retry-safe webhooks and COD side effects, and approvals that can be decided.

-- NULL until the job is safely in the queue. A provider retry re-queues events left at NULL.
ALTER TABLE webhook_events ADD COLUMN IF NOT EXISTS queued_at TIMESTAMPTZ;
UPDATE webhook_events SET queued_at = received_at WHERE queued_at IS NULL;

-- NULL until Salla accepted the tag/status for a shopper's answer. Older answers count as done.
ALTER TABLE cod_flows ADD COLUMN IF NOT EXISTS salla_synced_at TIMESTAMPTZ;
UPDATE cod_flows SET salla_synced_at = COALESCE(closed_at, updated_at)
WHERE state IN ('confirmed', 'cancel_requested') AND salla_synced_at IS NULL;

-- A request can be decided until it expires. Existing requests get 24 hours from creation.
ALTER TABLE action_requests ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
UPDATE action_requests SET expires_at = created_at + interval '24 hours' WHERE expires_at IS NULL;
ALTER TABLE action_requests ALTER COLUMN expires_at SET DEFAULT now() + interval '24 hours';
ALTER TABLE action_requests ALTER COLUMN expires_at SET NOT NULL;

-- Expiry is read from expires_at, so no job has to run for an item to reach the staff list.
CREATE OR REPLACE VIEW staff_call_list_view AS
SELECT
    cf.id::text AS id,
    cf.store_id,
    'cod_flow' AS source,
    cf.salla_order_id,
    cf.order_ref AS title,
    cf.total_amount,
    cf.currency,
    cf.state,
    cf.phone_enc,
    cf.first_name_enc,
    cf.created_at,
    cf.updated_at
FROM cod_flows cf
WHERE cf.state = 'unconfirmed'
UNION ALL
SELECT
    ar.id::text AS id,
    ar.store_id,
    'expired_approval' AS source,
    NULL AS salla_order_id,
    ar.tool AS title,
    NULL AS total_amount,
    NULL AS currency,
    'expired' AS state,
    NULL AS phone_enc,
    NULL AS first_name_enc,
    ar.created_at,
    ar.expires_at AS updated_at
FROM action_requests ar
WHERE ar.status = 'pending' AND ar.expires_at <= now();
