-- Additive migration 022: Single-use activation codes for customer desktop self-registration
-- with authenticated-encrypted idempotent recovery for interrupted responses.

CREATE TABLE IF NOT EXISTS pos_activation_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code_hash VARCHAR(128) NOT NULL UNIQUE,
  label VARCHAR(120) NOT NULL,
  preset_device_name VARCHAR(120),
  preset_terminal_code VARCHAR(64),
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  redeemed_at TIMESTAMPTZ,
  redeemed_device_id UUID REFERENCES pos_devices(id) ON DELETE SET NULL,
  revoked_at TIMESTAMPTZ,
  revoked_by UUID REFERENCES users(id) ON DELETE SET NULL,
  activation_request_id VARCHAR(128),
  recovery_token_ciphertext TEXT,
  recovery_expires_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_pos_activation_codes_expires ON pos_activation_codes(expires_at);
CREATE INDEX IF NOT EXISTS idx_pos_activation_codes_created ON pos_activation_codes(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pos_activation_codes_device ON pos_activation_codes(redeemed_device_id);
