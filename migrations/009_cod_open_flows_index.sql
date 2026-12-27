-- Migration 009: the reminder/timeout job reads unanswered COD orders every minute.
CREATE INDEX IF NOT EXISTS cod_flows_open_idx ON cod_flows (id)
WHERE state IN ('new', 'awaiting', 'reminded');
