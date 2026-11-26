-- 009_client_feedback.sql
-- 1. Simplified M-Pesa verification status (CONFIRMED / NOT_CONFIRMED)
ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS verification_status VARCHAR(20) NOT NULL DEFAULT 'NOT_CONFIRMED'
    CHECK (verification_status IN ('CONFIRMED', 'NOT_CONFIRMED'));

UPDATE payments
SET verification_status = CASE WHEN status = 'PAID' THEN 'CONFIRMED' ELSE 'NOT_CONFIRMED' END
WHERE verification_status = 'NOT_CONFIRMED' AND status = 'PAID';

-- 2. Stock purchase editing & 16% VAT tracking
ALTER TABLE product_purchases
  ADD COLUMN IF NOT EXISTS purchase_unit VARCHAR(32) NOT NULL DEFAULT 'Packet',
  ADD COLUMN IF NOT EXISTS subtotal NUMERIC(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS vat_rate NUMERIC(5,4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS vat_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS vat_treatment VARCHAR(20) NOT NULL DEFAULT 'EXEMPT'
    CHECK (vat_treatment IN ('EXCLUSIVE', 'INCLUSIVE', 'EXEMPT')),
  ADD COLUMN IF NOT EXISTS edited_by UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS edit_reason TEXT;

UPDATE product_purchases
SET subtotal = total_cost,
    vat_rate = 0,
    vat_amount = 0,
    vat_treatment = 'EXEMPT'
WHERE subtotal = 0 AND total_cost > 0;

-- 3. Daily Expenditure Management (separate from stock purchases)
CREATE TABLE IF NOT EXISTS daily_expenditures (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_expense_id UUID UNIQUE,
  purchased_by_name VARCHAR(120) NOT NULL,
  description VARCHAR(240) NOT NULL,
  category VARCHAR(64) NOT NULL,
  quantity NUMERIC(12,4) NOT NULL CHECK (quantity > 0),
  unit_of_measure VARCHAR(32) NOT NULL,
  unit_cost NUMERIC(12,2) NOT NULL CHECK (unit_cost >= 0),
  total_cost NUMERIC(12,2) NOT NULL CHECK (total_cost >= 0),
  receipt_reference VARCHAR(120),
  notes TEXT,
  status VARCHAR(24) NOT NULL DEFAULT 'PENDING_APPROVAL'
    CHECK (status IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED')),
  submitted_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  review_note TEXT
);

CREATE INDEX IF NOT EXISTS idx_daily_expenditures_status ON daily_expenditures(status, submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_daily_expenditures_category ON daily_expenditures(category, submitted_at DESC);
