\set ON_ERROR_STOP 0
INSERT INTO stores (salla_merchant_id, name) VALUES (111, 'AliStore');
-- 1 dedupe: second insert must do nothing
INSERT INTO webhook_events (source, salla_merchant_id, event_type, dedupe_key, payload_enc) VALUES ('salla',111,'order.created','k1','\x00') ON CONFLICT (source, dedupe_key) DO NOTHING;
INSERT INTO webhook_events (source, salla_merchant_id, event_type, dedupe_key, payload_enc) VALUES ('salla',111,'order.created','k1','\x00') ON CONFLICT (source, dedupe_key) DO NOTHING;
SELECT 'dedupe rows=' || count(*) FROM webhook_events;
-- 2 sku pair must be sorted (expect ERROR)
INSERT INTO sku_pair_counts (store_id, sku_a, sku_b, pair_count) SELECT id,'B','A',1 FROM stores;
-- 3 custom agent without owner (expect ERROR)
INSERT INTO agent_definitions (id, version, kind, manifest) VALUES ('m-x','1.0.0','custom','{}');
-- builtin ok
INSERT INTO agent_definitions (id, version, kind, manifest) VALUES ('r1-cod-confirmation','1.0.0','builtin','{}');
INSERT INTO store_agents (store_id, agent_id, agent_version, enabled) SELECT id,'r1-cod-confirmation','1.0.0',true FROM stores;
SELECT 'store_agents=' || count(*) FROM store_agents;
-- 4 audit log append-only for app role (expect INSERT ok, UPDATE ERROR)
SET ROLE fareeq_app;
INSERT INTO audit_log (actor_type, action, hash) VALUES ('system','test','\x01');
UPDATE audit_log SET action='x';
DELETE FROM audit_log;
RESET ROLE;
SELECT 'audit rows=' || count(*) FROM audit_log;
-- 5 uninstall cascade removes store data
DELETE FROM stores;
SELECT 'after delete store_agents=' || count(*) FROM store_agents;
