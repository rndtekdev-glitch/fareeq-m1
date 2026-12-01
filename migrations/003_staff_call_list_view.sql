-- Migration 003: Staff Call List View
-- Implements v0.3/v0.4 requirement: VIEW over cod_flows (unconfirmed) + expired approvals.
-- Note: Does not join directly to avoid BYTEA decryption issues in SQL.

CREATE OR REPLACE VIEW staff_call_list_view AS
-- Part 1: Unconfirmed COD flows (ready for staff call)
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

-- Part 2: Expired approvals (action needed by staff)
SELECT 
    ar.id::text AS id,
    ar.store_id,
    'expired_approval' AS source,
    NULL AS salla_order_id,
    ar.tool AS title,
    NULL AS total_amount,
    NULL AS currency,
    ap.decision AS state,
    NULL AS phone_enc,
    NULL AS first_name_enc,
    ar.created_at,
    ap.decided_at AS updated_at
FROM approvals ap
JOIN action_requests ar ON ap.action_request_id = ar.id
WHERE ap.decision = 'expired' AND ar.status = 'pending';