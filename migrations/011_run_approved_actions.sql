-- Migration 011: approved actions are now run by the worker, once.
-- Status: pending -> approved -> executing -> executed | not_done | unclear, and closed by staff.

-- Until now, staff were told to do approved actions themselves in Salla. Never run those again.
UPDATE action_requests SET status = 'closed' WHERE status = 'approved';

ALTER TABLE action_requests ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS action_requests_approved_idx ON action_requests (created_at)
  WHERE status = 'approved';

-- Adds approved actions that did not run, or may have run, and the input so staff can read it.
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
    cf.updated_at,
    NULL::text AS input_enc
FROM cod_flows cf
WHERE cf.state = 'unconfirmed'
UNION ALL
SELECT
    ar.id::text AS id,
    ar.store_id,
    CASE WHEN ar.status = 'pending' THEN 'expired_approval' ELSE 'failed_action' END AS source,
    NULL AS salla_order_id,
    ar.tool AS title,
    NULL AS total_amount,
    NULL AS currency,
    CASE ar.status WHEN 'pending' THEN 'expired' WHEN 'not_done' THEN 'not_done' ELSE 'unclear' END AS state,
    NULL AS phone_enc,
    NULL AS first_name_enc,
    ar.created_at,
    COALESCE(ar.started_at, ar.expires_at) AS updated_at,
    convert_from(ar.input_enc, 'UTF8') AS input_enc
FROM action_requests ar
WHERE (ar.status = 'pending' AND ar.expires_at <= now())
   OR ar.status IN ('not_done', 'unclear')
   -- The app stopped in the middle, so nobody knows whether the action happened.
   OR (ar.status = 'executing' AND ar.started_at < now() - interval '10 minutes');
