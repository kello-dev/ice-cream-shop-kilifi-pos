-- Ice Cream Shop Kilifi - Forward-Only Migration 003:
-- Safaricom M-Pesa Paybill (Manual & STK Push) + Direct Send Money Integration

-- 1. Extend payments.status to support CANCELLED and TIMED_OUT
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_status_check;
ALTER TABLE payments
  ADD CONSTRAINT payments_status_check
  CHECK (status IN ('PAID', 'PENDING', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'REFUNDED'));

-- 2. Add M-Pesa Paybill & Send Money tracking fields to payments
ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS mpesa_mode VARCHAR(20) CHECK (mpesa_mode IS NULL OR mpesa_mode IN ('PAYBILL_STK', 'PAYBILL_MANUAL', 'SEND_MONEY')),
  ADD COLUMN IF NOT EXISTS account_reference VARCHAR(64),
  ADD COLUMN IF NOT EXISTS checkout_request_id VARCHAR(120),
  ADD COLUMN IF NOT EXISTS merchant_request_id VARCHAR(120),
  ADD COLUMN IF NOT EXISTS mpesa_receipt_number VARCHAR(64),
  ADD COLUMN IF NOT EXISTS payer_phone VARCHAR(24),
  ADD COLUMN IF NOT EXISTS mpesa_trans_time TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS result_code INT,
  ADD COLUMN IF NOT EXISTS result_desc TEXT;

-- Enforce uniqueness for idempotency & prevent reuse of M-Pesa transaction codes
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_checkout_request_id
  ON payments(checkout_request_id) WHERE checkout_request_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_mpesa_receipt_number
  ON payments(mpesa_receipt_number) WHERE mpesa_receipt_number IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payments_account_reference
  ON payments(account_reference) WHERE account_reference IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payments_payer_phone
  ON payments(payer_phone) WHERE payer_phone IS NOT NULL;

-- 3. Unmatched M-Pesa C2B Payments Queue (for ambiguous/unmatched Paybill callbacks)
CREATE TABLE IF NOT EXISTS unmatched_mpesa_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  trans_id VARCHAR(64) NOT NULL UNIQUE,
  trans_amount NUMERIC(10,2) NOT NULL CHECK (trans_amount >= 0),
  msisdn VARCHAR(40),
  first_name VARCHAR(120),
  middle_name VARCHAR(120),
  last_name VARCHAR(120),
  bill_ref_number VARCHAR(120),
  business_short_code VARCHAR(32),
  trans_time VARCHAR(32),
  status VARCHAR(24) NOT NULL DEFAULT 'UNMATCHED' CHECK (status IN ('UNMATCHED', 'ALLOCATED', 'IGNORED')),
  matched_payment_id UUID REFERENCES payments(id) ON DELETE SET NULL,
  allocated_by UUID REFERENCES users(id) ON DELETE SET NULL,
  allocated_at TIMESTAMPTZ,
  notes TEXT,
  raw_payload JSONB NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_unmatched_mpesa_status
  ON unmatched_mpesa_payments(status, received_at DESC);
