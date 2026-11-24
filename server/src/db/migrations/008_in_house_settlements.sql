-- 008_in_house_settlements.sql
-- Support UNPAID / PARTIALLY_PAID / PAID status and partial/full settlement records for IN_HOUSE consumption.

ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS in_house_status VARCHAR(20)
    CHECK (in_house_status IS NULL OR in_house_status IN ('UNPAID', 'PARTIALLY_PAID', 'PAID')),
  ADD COLUMN IF NOT EXISTS in_house_amount_paid NUMERIC(10,2) NOT NULL DEFAULT 0;

-- Backfill existing IN_HOUSE records safely without overwriting settled records
UPDATE payments
SET in_house_amount_paid = CASE WHEN in_house_settled THEN amount ELSE 0 END,
    in_house_status = CASE WHEN in_house_settled THEN 'PAID' ELSE 'UNPAID' END
WHERE method = 'IN_HOUSE'
  AND in_house_status IS NULL;

CREATE TABLE IF NOT EXISTS in_house_settlements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id UUID NOT NULL REFERENCES payments(id) ON DELETE RESTRICT,
  sale_id UUID NOT NULL REFERENCES sales(id) ON DELETE RESTRICT,
  client_settlement_id UUID UNIQUE,
  amount NUMERIC(10,2) NOT NULL CHECK (amount > 0),
  settled_method VARCHAR(16) NOT NULL CHECK (settled_method IN ('CASH', 'MPESA')),
  transaction_reference VARCHAR(120),
  received_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  notes TEXT,
  settled_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_in_house_settlements_payment ON in_house_settlements(payment_id, settled_at DESC);
CREATE INDEX IF NOT EXISTS idx_in_house_settlements_method ON in_house_settlements(settled_method, settled_at DESC);

-- Backfill historical settled IN_HOUSE records so collections reporting remains consistent
INSERT INTO in_house_settlements (
  payment_id, sale_id, amount, settled_method, transaction_reference, received_by, settled_at
)
SELECT p.id, p.sale_id, p.amount, COALESCE(p.in_house_settled_method, 'CASH'),
       p.transaction_reference, COALESCE(p.in_house_settled_by, p.verified_by, s.cashier_id),
       COALESCE(p.in_house_settled_at, p.verified_at, p.created_at)
FROM payments p
JOIN sales s ON s.id = p.sale_id
WHERE p.method = 'IN_HOUSE'
  AND p.in_house_settled = TRUE
  AND NOT EXISTS (
    SELECT 1 FROM in_house_settlements ihs WHERE ihs.payment_id = p.id
  );
