-- Migration 012: Cart recovery (R2) safeguards.
-- v1 safe: off by default. Needs an off-switch per store, a global kill switch,
-- a delay with Riyadh quiet hours, one message per cart ever, and marketing
-- consent before a cart-recovery message goes out.

-- Per-store settings for cart recovery. Off by default (v1 safe).
CREATE TABLE IF NOT EXISTS cart_recovery_settings (
  store_id BIGINT PRIMARY KEY REFERENCES stores(id) ON DELETE CASCADE,
  cart_recovery_enabled BOOLEAN NOT NULL DEFAULT false,
  cart_recovery_delay_minutes INTEGER NOT NULL DEFAULT 30,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per (store, cart). Ensures one message per cart ever: a row with
-- cart_recovery_sent_at NOT NULL is never sent again.
CREATE TABLE IF NOT EXISTS cart_recovery_attempts (
  store_id BIGINT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  cart_id TEXT NOT NULL,
  phone_enc TEXT,
  phone_hash TEXT,
  customer_name_enc TEXT,
  scheduled_for TIMESTAMPTZ NOT NULL,
  cart_recovery_sent_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'scheduled'
    CHECK (status IN ('scheduled', 'sent', 'cancelled')),
  cancel_reason TEXT,
  order_placed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, cart_id)
);
CREATE INDEX IF NOT EXISTS cart_recovery_due_idx ON cart_recovery_attempts (scheduled_for)
  WHERE status = 'scheduled';

-- PDPL marketing consent (per store, per shopper).
-- Cart recovery / marketing sends check this; COD confirmation (transactional)
-- does not.
CREATE TABLE IF NOT EXISTS marketing_consent (
  store_id BIGINT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  phone_hash TEXT NOT NULL,
  granted BOOLEAN NOT NULL DEFAULT false,
  source TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, phone_hash)
);
