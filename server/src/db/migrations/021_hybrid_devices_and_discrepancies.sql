-- Additive migration 021: Hybrid Windows POS device enrollment, offline credentials,
-- structured stock discrepancies, and local durable sync outbox/state.

CREATE TABLE IF NOT EXISTS pos_devices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  device_name VARCHAR(120) NOT NULL,
  terminal_code VARCHAR(64) NOT NULL,
  device_token_hash VARCHAR(128) NOT NULL,
  enrolled_by UUID REFERENCES users(id) ON DELETE SET NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  revoked_at TIMESTAMPTZ,
  revoked_by UUID REFERENCES users(id) ON DELETE SET NULL,
  last_seen_at TIMESTAMPTZ,
  last_sync_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pos_devices_active ON pos_devices(is_active);
CREATE INDEX IF NOT EXISTS idx_pos_devices_token_hash ON pos_devices(device_token_hash);

CREATE TABLE IF NOT EXISTS device_offline_enrollments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id UUID NOT NULL REFERENCES pos_devices(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  offline_verifier_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(device_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_device_offline_enrollments_device ON device_offline_enrollments(device_id);

CREATE TABLE IF NOT EXISTS stock_discrepancies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sale_id UUID REFERENCES sales(id) ON DELETE CASCADE,
  client_tx_id UUID,
  product_id UUID REFERENCES products(id) ON DELETE SET NULL,
  flavour_id UUID REFERENCES flavours(id) ON DELETE SET NULL,
  device_id UUID REFERENCES pos_devices(id) ON DELETE SET NULL,
  terminal_id VARCHAR(64),
  expected_available NUMERIC(12, 4) NOT NULL DEFAULT 0,
  sold_quantity NUMERIC(12, 4) NOT NULL DEFAULT 0,
  shortage_amount NUMERIC(12, 4) NOT NULL DEFAULT 0,
  status VARCHAR(24) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'ACKNOWLEDGED', 'ADJUSTED')),
  reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  resolution_notes TEXT,
  stock_movement_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_stock_discrepancies_status ON stock_discrepancies(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stock_discrepancies_sale ON stock_discrepancies(sale_id);

CREATE TABLE IF NOT EXISTS sync_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_type VARCHAR(40) NOT NULL CHECK (
    entity_type IN ('SALE', 'PURCHASE', 'EXPENDITURE', 'SHIFT', 'IN_HOUSE_SETTLEMENT', 'STOCK_ADJUSTMENT')
  ),
  client_tx_id UUID NOT NULL UNIQUE,
  payload_json JSONB NOT NULL,
  payload_hash VARCHAR(128) NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'PENDING' CHECK (
    status IN ('PENDING', 'SYNCING', 'SYNCED', 'CONFLICT', 'FAILED')
  ),
  attempts INT NOT NULL DEFAULT 0,
  next_retry_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  synced_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sync_outbox_status ON sync_outbox(status, next_retry_at, created_at);

CREATE TABLE IF NOT EXISTS sync_state (
  key VARCHAR(80) PRIMARY KEY,
  value JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
