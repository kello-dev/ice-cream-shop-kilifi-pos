-- Migration 018: Single-use, target-bound discount authorizations & sale payload idempotency hash

CREATE TABLE IF NOT EXISTS discount_authorizations (
  jti UUID PRIMARY KEY,
  target_type VARCHAR(10) NOT NULL CHECK (target_type IN ('SALE', 'ORDER')),
  authorizer_id UUID NOT NULL REFERENCES users(id),
  cashier_id UUID NOT NULL REFERENCES users(id),
  max_discount_amount NUMERIC(12, 2) NOT NULL CHECK (max_discount_amount > 0),
  bound_client_tx_id UUID NULL,
  bound_order_id UUID NULL REFERENCES open_orders(id) ON DELETE SET NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ NULL,
  consumed_sale_id UUID NULL REFERENCES sales(id) ON DELETE SET NULL,
  revoked_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (NOT (bound_client_tx_id IS NOT NULL AND bound_order_id IS NOT NULL)),
  CHECK (
    (target_type = 'SALE' AND bound_client_tx_id IS NOT NULL AND bound_order_id IS NULL) OR
    (target_type = 'ORDER' AND bound_client_tx_id IS NULL)
  ),
  CHECK (
    consumed_at IS NULL OR target_type = 'SALE' OR bound_order_id IS NOT NULL
  )
);

CREATE INDEX IF NOT EXISTS idx_discount_auth_cashier_exp
  ON discount_authorizations (cashier_id, expires_at);

CREATE INDEX IF NOT EXISTS idx_discount_auth_bound_order
  ON discount_authorizations (bound_order_id)
  WHERE bound_order_id IS NOT NULL;

ALTER TABLE open_orders
  ADD COLUMN IF NOT EXISTS discount_authorization_jti UUID NULL
  REFERENCES discount_authorizations(jti) ON DELETE SET NULL;

ALTER TABLE sales
  ADD COLUMN IF NOT EXISTS payload_hash VARCHAR(64) NULL;
