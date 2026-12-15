import { DbPool } from './pool.js';

const UUID_DEFAULT =
  "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)),2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)),2) || '-' || hex(randomblob(6))))";

const NOW_DEFAULT = "(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))";

const APPLIED_MIGRATION_FILENAMES = [
  '001_initial_schema.sql',
  '002_recipes_inventory_shifts_split_payments.sql',
  '003_mpesa_paybill_and_send_money.sql',
  '004_client_enhancements.sql',
  '005_product_images.sql',
  '006_purchase_idempotency.sql',
  '007_email_verification_and_recovery.sql',
  '008_in_house_settlements.sql',
  '009_client_feedback.sql',
  '010_account_management_policy.sql',
  '011_split_allocations_and_offline_sync.sql',
  '012_water_products.sql',
  '013_opening_stock_snapshots.sql',
  '014_admin_delete_tracking.sql',
  '015_product_stock_movements.sql',
  '016_product_units_serving.sql',
  '017_packet_scoops_23.sql',
  '018_discount_authorizations.sql',
  '019_fix_discount_auth_order_delete.sql',
  '020_security_and_performance_hardening.sql',
  '021_hybrid_devices_and_discrepancies.sql',
  '022_device_activation_codes.sql',
  '023_shift_admin_verification.sql',
  '024_product_selling_options.sql',
] as const;

const SQLITE_DDL_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS schema_migrations (
    filename TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,

  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    username TEXT NOT NULL UNIQUE,
    full_name TEXT NOT NULL,
    email TEXT UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('ADMIN', 'MANAGER', 'CASHIER')),
    is_active INTEGER NOT NULL DEFAULT 1,
    can_manage_products INTEGER NOT NULL DEFAULT 0,
    can_manage_inventory INTEGER NOT NULL DEFAULT 0,
    can_authorize_discounts INTEGER NOT NULL DEFAULT 0,
    can_manage_recipes INTEGER NOT NULL DEFAULT 0,
    can_manage_suppliers_purchases INTEGER NOT NULL DEFAULT 0,
    can_manage_shifts INTEGER NOT NULL DEFAULT 0,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    email_verified INTEGER NOT NULL DEFAULT 0,
    email_verified_at TEXT,
    token_version INTEGER NOT NULL DEFAULT 1,
    deleted_at TEXT,
    deleted_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    delete_reason TEXT,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    updated_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,

  `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_unique
    ON users (LOWER(email))
    WHERE email IS NOT NULL AND TRIM(email) <> ''`,

  `CREATE TABLE IF NOT EXISTS email_tokens (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    purpose TEXT NOT NULL CHECK (purpose IN ('EMAIL_VERIFICATION', 'PASSWORD_RESET')),
    token_hash TEXT NOT NULL UNIQUE,
    pending_email TEXT,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,

  `CREATE INDEX IF NOT EXISTS idx_email_tokens_user_purpose
    ON email_tokens(user_id, purpose, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS terminals (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    terminal_code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    last_seen_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,

  `CREATE TABLE IF NOT EXISTS categories (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    name TEXT NOT NULL UNIQUE,
    description TEXT,
    has_toppings_option INTEGER NOT NULL DEFAULT 0,
    requires_flavour INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0,
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,

  `CREATE TABLE IF NOT EXISTS flavours (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    name TEXT NOT NULL UNIQUE,
    stock_units INTEGER NOT NULL DEFAULT 100,
    low_stock_threshold INTEGER NOT NULL DEFAULT 15,
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    updated_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,

  `CREATE TABLE IF NOT EXISTS products (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    category_id TEXT NOT NULL REFERENCES categories(id) ON DELETE RESTRICT,
    flavour_id TEXT REFERENCES flavours(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    description TEXT,
    image_url TEXT,
    base_price REAL NOT NULL CHECK (base_price >= 0),
    toppings_price REAL CHECK (toppings_price IS NULL OR toppings_price >= 0),
    plain_enabled INTEGER NOT NULL DEFAULT 1,
    toppings_enabled INTEGER NOT NULL DEFAULT 0,
    stock_units INTEGER NOT NULL DEFAULT 0,
    low_stock_threshold INTEGER NOT NULL DEFAULT 10 CHECK (low_stock_threshold >= 0),
    purchase_unit TEXT NOT NULL DEFAULT 'Packet',
    consumption_unit TEXT NOT NULL DEFAULT 'Scoop',
    scoops_per_packet REAL NOT NULL DEFAULT 1 CHECK (scoops_per_packet > 0),
    last_purchase_cost REAL DEFAULT 0,
    is_active INTEGER NOT NULL DEFAULT 1,
    archived_at TEXT,
    archived_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    archive_reason TEXT,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    updated_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    UNIQUE(category_id, name)
  )`,

  `CREATE TABLE IF NOT EXISTS suppliers (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    name TEXT NOT NULL UNIQUE,
    contact_person TEXT,
    phone TEXT,
    email TEXT,
    address TEXT,
    notes TEXT,
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    updated_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,

  `CREATE TABLE IF NOT EXISTS ingredients (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    sku TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL UNIQUE,
    description TEXT,
    category TEXT NOT NULL DEFAULT 'General',
    supplier_id TEXT REFERENCES suppliers(id) ON DELETE SET NULL,
    purchase_unit TEXT NOT NULL,
    consumption_unit TEXT NOT NULL,
    pack_size REAL NOT NULL DEFAULT 1 CHECK (pack_size > 0),
    conversion_factor REAL NOT NULL DEFAULT 1 CHECK (conversion_factor > 0),
    purchase_cost REAL NOT NULL DEFAULT 0 CHECK (purchase_cost >= 0),
    current_stock REAL NOT NULL DEFAULT 0,
    reorder_level REAL NOT NULL DEFAULT 0 CHECK (reorder_level >= 0),
    expiry_date TEXT,
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    updated_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,

  `CREATE INDEX IF NOT EXISTS idx_ingredients_sku ON ingredients(sku)`,

  `CREATE TABLE IF NOT EXISTS recipes (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    name TEXT NOT NULL,
    product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
    is_active INTEGER NOT NULL DEFAULT 1,
    active_version_id TEXT,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    updated_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,

  `CREATE INDEX IF NOT EXISTS idx_recipes_product_id ON recipes(product_id)`,

  `CREATE TABLE IF NOT EXISTS recipe_versions (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    recipe_id TEXT NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
    version_number INTEGER NOT NULL,
    servings_yield REAL NOT NULL DEFAULT 1 CHECK (servings_yield > 0),
    instructions TEXT,
    total_recipe_cost REAL NOT NULL DEFAULT 0,
    cost_per_serving REAL NOT NULL DEFAULT 0,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    UNIQUE(recipe_id, version_number)
  )`,

  `CREATE TABLE IF NOT EXISTS recipe_version_ingredients (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    recipe_version_id TEXT NOT NULL REFERENCES recipe_versions(id) ON DELETE CASCADE,
    ingredient_id TEXT NOT NULL REFERENCES ingredients(id) ON DELETE RESTRICT,
    quantity REAL NOT NULL CHECK (quantity > 0),
    unit TEXT NOT NULL,
    unit_cost_snapshot REAL NOT NULL DEFAULT 0,
    line_cost REAL NOT NULL DEFAULT 0
  )`,

  `CREATE TABLE IF NOT EXISTS shifts (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    cashier_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    terminal_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'PENDING_ADMIN_APPROVAL', 'CLOSED', 'RECONCILED', 'REJECTED')),
    opening_float REAL NOT NULL DEFAULT 0 CHECK (opening_float >= 0),
    opened_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    closed_at TEXT,
    actual_closing_cash REAL,
    expected_closing_cash REAL,
    cash_variance REAL,
    closing_notes TEXT,
    reconciled_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    reconciled_at TEXT,
    reconciliation_notes TEXT,
    approval_status TEXT,
    approved_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    approved_at TEXT,
    approval_notes TEXT,
    rejected_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    rejected_at TEXT,
    rejection_reason TEXT,
    cash_sales_total REAL,
    cash_refunds_total REAL,
    cash_movements_net REAL
  )`,

  `CREATE INDEX IF NOT EXISTS idx_shifts_cashier_status ON shifts(cashier_id, status)`,

  `CREATE INDEX IF NOT EXISTS idx_shifts_status_opened ON shifts(status, opened_at DESC)`,

  `CREATE UNIQUE INDEX IF NOT EXISTS idx_shifts_one_open_per_cashier
    ON shifts(cashier_id)
    WHERE status = 'OPEN'`,

  `CREATE TABLE IF NOT EXISTS shift_cash_movements (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    shift_id TEXT NOT NULL REFERENCES shifts(id) ON DELETE CASCADE,
    type TEXT NOT NULL CHECK (type IN ('PAYOUT', 'WITHDRAWAL', 'FLOAT_TOPUP')),
    amount REAL NOT NULL CHECK (amount > 0),
    reason TEXT NOT NULL,
    actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,

  `CREATE TABLE IF NOT EXISTS sales (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    client_tx_id TEXT NOT NULL UNIQUE,
    receipt_number TEXT NOT NULL UNIQUE,
    terminal_id TEXT NOT NULL,
    cashier_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    shift_id TEXT REFERENCES shifts(id) ON DELETE SET NULL,
    subtotal REAL NOT NULL CHECK (subtotal >= 0),
    discount_amount REAL NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
    discount_reason TEXT,
    discount_authorized_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    tax_rate REAL NOT NULL DEFAULT 0 CHECK (tax_rate >= 0),
    tax_amount REAL NOT NULL DEFAULT 0 CHECK (tax_amount >= 0),
    total_amount REAL NOT NULL CHECK (total_amount >= 0),
    status TEXT NOT NULL CHECK (status IN ('COMPLETED', 'PENDING_PAYMENT', 'REFUNDED', 'VOIDED')),
    sync_status TEXT NOT NULL DEFAULT 'SYNCED' CHECK (sync_status IN ('SYNCED', 'CONFLICT')),
    sync_notes TEXT,
    created_offline INTEGER NOT NULL DEFAULT 0,
    sold_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    synced_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    refunded_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    refund_reason TEXT,
    refunded_at TEXT,
    payload_hash TEXT
  )`,

  `CREATE INDEX IF NOT EXISTS idx_sales_sold_at ON sales(sold_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_sales_cashier ON sales(cashier_id)`,
  `CREATE INDEX IF NOT EXISTS idx_sales_shift_id ON sales(shift_id)`,

  `CREATE TABLE IF NOT EXISTS sale_items (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    sale_id TEXT NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    product_name_snapshot TEXT NOT NULL,
    category_name_snapshot TEXT NOT NULL,
    flavour_id TEXT REFERENCES flavours(id) ON DELETE SET NULL,
    flavour_name_snapshot TEXT,
    has_toppings INTEGER NOT NULL DEFAULT 0,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    unit_price REAL NOT NULL CHECK (unit_price >= 0),
    line_total REAL NOT NULL CHECK (line_total >= 0),
    recipe_version_id TEXT REFERENCES recipe_versions(id) ON DELETE SET NULL,
    recipe_cost_per_serving_snapshot REAL
  )`,

  `CREATE INDEX IF NOT EXISTS idx_sale_items_sale_id ON sale_items(sale_id)`,
  `CREATE INDEX IF NOT EXISTS idx_sale_items_product_id ON sale_items(product_id)`,

  `CREATE TABLE IF NOT EXISTS payments (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    sale_id TEXT NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
    method TEXT NOT NULL CHECK (method IN ('CASH', 'MPESA', 'CARD', 'IN_HOUSE')),
    amount REAL NOT NULL CHECK (amount >= 0),
    status TEXT NOT NULL CHECK (status IN ('PAID', 'PENDING', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'REFUNDED')),
    transaction_reference TEXT,
    amount_tendered REAL,
    change_given REAL,
    provider_payload TEXT,
    verified_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    verified_at TEXT,
    mpesa_mode TEXT CHECK (mpesa_mode IS NULL OR mpesa_mode IN ('PAYBILL_STK', 'PAYBILL_MANUAL', 'SEND_MONEY')),
    account_reference TEXT,
    checkout_request_id TEXT,
    merchant_request_id TEXT,
    mpesa_receipt_number TEXT,
    payer_phone TEXT,
    mpesa_trans_time TEXT,
    result_code INTEGER,
    result_desc TEXT,
    in_house_person TEXT,
    in_house_settled INTEGER NOT NULL DEFAULT 0,
    in_house_settled_at TEXT,
    in_house_settled_method TEXT,
    in_house_settled_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    in_house_status TEXT CHECK (in_house_status IS NULL OR in_house_status IN ('UNPAID', 'PARTIALLY_PAID', 'PAID')),
    in_house_amount_paid REAL NOT NULL DEFAULT 0,
    verification_status TEXT NOT NULL DEFAULT 'NOT_CONFIRMED' CHECK (verification_status IN ('CONFIRMED', 'NOT_CONFIRMED')),
    client_payment_id TEXT,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,

  `CREATE INDEX IF NOT EXISTS idx_payments_sale_id ON payments(sale_id)`,
  `CREATE INDEX IF NOT EXISTS idx_payments_status ON payments(status)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_checkout_request_id ON payments(checkout_request_id) WHERE checkout_request_id IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_mpesa_receipt_number ON payments(mpesa_receipt_number) WHERE mpesa_receipt_number IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_payments_account_reference ON payments(account_reference) WHERE account_reference IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_payments_payer_phone ON payments(payer_phone) WHERE payer_phone IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_client_payment_id_unique ON payments(client_payment_id) WHERE client_payment_id IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS unmatched_mpesa_payments (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    trans_id TEXT NOT NULL UNIQUE,
    trans_amount REAL NOT NULL CHECK (trans_amount >= 0),
    msisdn TEXT,
    first_name TEXT,
    middle_name TEXT,
    last_name TEXT,
    bill_ref_number TEXT,
    business_short_code TEXT,
    trans_time TEXT,
    status TEXT NOT NULL DEFAULT 'UNMATCHED' CHECK (status IN ('UNMATCHED', 'ALLOCATED', 'IGNORED')),
    matched_payment_id TEXT REFERENCES payments(id) ON DELETE SET NULL,
    allocated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    allocated_at TEXT,
    notes TEXT,
    raw_payload TEXT NOT NULL,
    received_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,

  `CREATE INDEX IF NOT EXISTS idx_unmatched_mpesa_status ON unmatched_mpesa_payments(status, received_at DESC)`,

  `CREATE TABLE IF NOT EXISTS in_house_settlements (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    payment_id TEXT NOT NULL REFERENCES payments(id) ON DELETE RESTRICT,
    sale_id TEXT NOT NULL REFERENCES sales(id) ON DELETE RESTRICT,
    client_settlement_id TEXT UNIQUE,
    amount REAL NOT NULL CHECK (amount > 0),
    settled_method TEXT NOT NULL CHECK (settled_method IN ('CASH', 'MPESA')),
    transaction_reference TEXT,
    received_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    notes TEXT,
    settled_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,

  `CREATE INDEX IF NOT EXISTS idx_in_house_settlements_payment ON in_house_settlements(payment_id, settled_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_in_house_settlements_method ON in_house_settlements(settled_method, settled_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_in_house_settlements_sale_id ON in_house_settlements(sale_id)`,

  `CREATE TABLE IF NOT EXISTS sale_split_allocations (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    sale_id TEXT NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
    client_allocation_id TEXT,
    split_mode TEXT NOT NULL CHECK (split_mode IN ('EQUAL', 'CUSTOM', 'ITEM_BASED')),
    customer_label TEXT NOT NULL,
    allocated_amount REAL NOT NULL CHECK (allocated_amount > 0),
    paid_amount REAL NOT NULL DEFAULT 0 CHECK (paid_amount >= 0),
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PARTIAL', 'PAID', 'REFUNDED')),
    assigned_items TEXT NOT NULL DEFAULT '[]',
    payment_id TEXT REFERENCES payments(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    updated_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,

  `CREATE INDEX IF NOT EXISTS idx_sale_split_allocations_sale ON sale_split_allocations(sale_id, created_at ASC)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_sale_split_allocations_client_id ON sale_split_allocations(client_allocation_id) WHERE client_allocation_id IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS open_orders (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    order_reference TEXT NOT NULL UNIQUE,
    customer_label TEXT,
    terminal_id TEXT NOT NULL,
    cashier_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'HELD', 'COMPLETED', 'CANCELLED')),
    items TEXT NOT NULL DEFAULT '[]',
    subtotal REAL NOT NULL DEFAULT 0 CHECK (subtotal >= 0),
    discount_amount REAL NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
    discount_reason TEXT,
    discount_authorized_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    discount_authorization_jti TEXT REFERENCES discount_authorizations(jti) ON DELETE SET NULL,
    total_amount REAL NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
    completed_sale_id TEXT REFERENCES sales(id) ON DELETE SET NULL,
    cancelled_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    cancel_reason TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    updated_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,

  `CREATE INDEX IF NOT EXISTS idx_open_orders_status ON open_orders(status, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_open_orders_cashier ON open_orders(cashier_id, status)`,

  `CREATE TABLE IF NOT EXISTS discount_authorizations (
    jti TEXT PRIMARY KEY,
    target_type TEXT NOT NULL CHECK (target_type IN ('SALE', 'ORDER')),
    authorizer_id TEXT NOT NULL REFERENCES users(id),
    cashier_id TEXT NOT NULL REFERENCES users(id),
    max_discount_amount REAL NOT NULL CHECK (max_discount_amount > 0),
    bound_client_tx_id TEXT,
    bound_order_id TEXT REFERENCES open_orders(id) ON DELETE SET NULL,
    expires_at TEXT NOT NULL,
    consumed_at TEXT,
    consumed_sale_id TEXT REFERENCES sales(id) ON DELETE SET NULL,
    revoked_at TEXT,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    CHECK (NOT (bound_client_tx_id IS NOT NULL AND bound_order_id IS NOT NULL)),
    CHECK (
      (target_type = 'SALE' AND bound_client_tx_id IS NOT NULL AND bound_order_id IS NULL) OR
      (target_type = 'ORDER' AND bound_client_tx_id IS NULL)
    ),
    CHECK (
      consumed_at IS NULL OR target_type = 'SALE' OR bound_order_id IS NOT NULL
    )
  )`,

  `CREATE INDEX IF NOT EXISTS idx_discount_auth_cashier_exp ON discount_authorizations(cashier_id, expires_at)`,
  `CREATE INDEX IF NOT EXISTS idx_discount_auth_bound_order ON discount_authorizations(bound_order_id) WHERE bound_order_id IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS product_purchases (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    supplier_id TEXT REFERENCES suppliers(id) ON DELETE SET NULL,
    packets_purchased REAL NOT NULL CHECK (packets_purchased > 0),
    scoops_per_packet_snapshot REAL NOT NULL CHECK (scoops_per_packet_snapshot > 0),
    total_scoops_received INTEGER NOT NULL CHECK (total_scoops_received > 0),
    total_cost REAL NOT NULL CHECK (total_cost >= 0),
    cost_per_scoop REAL NOT NULL CHECK (cost_per_scoop >= 0),
    purchase_date TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    notes TEXT,
    actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    client_purchase_id TEXT,
    purchase_unit TEXT NOT NULL DEFAULT 'Packet',
    subtotal REAL NOT NULL DEFAULT 0,
    vat_rate REAL NOT NULL DEFAULT 0,
    vat_amount REAL NOT NULL DEFAULT 0,
    vat_treatment TEXT NOT NULL DEFAULT 'EXEMPT' CHECK (vat_treatment IN ('EXCLUSIVE', 'INCLUSIVE', 'EXEMPT')),
    edited_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    edited_at TEXT,
    edit_reason TEXT,
    status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'VOIDED')),
    deleted_at TEXT,
    deleted_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    delete_reason TEXT,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,

  `CREATE INDEX IF NOT EXISTS idx_product_purchases_product ON product_purchases(product_id, purchase_date DESC)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_product_purchases_client_id ON product_purchases(client_purchase_id) WHERE client_purchase_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_product_purchases_purchase_date ON product_purchases(purchase_date DESC)`,

  `CREATE TABLE IF NOT EXISTS product_stock_movements (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    flavour_id TEXT REFERENCES flavours(id) ON DELETE SET NULL,
    movement_type TEXT NOT NULL CHECK (movement_type IN ('PURCHASE', 'PURCHASE_EDIT', 'PURCHASE_REVERSAL', 'SALE', 'REFUND', 'MANUAL_ADJUSTMENT')),
    quantity_delta INTEGER NOT NULL,
    balance_after INTEGER NOT NULL,
    reference_type TEXT,
    reference_id TEXT,
    idempotency_key TEXT UNIQUE,
    reason TEXT,
    actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,

  `CREATE INDEX IF NOT EXISTS idx_product_stock_movements_product_created ON product_stock_movements(product_id, created_at ASC, id ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_product_stock_movements_ref ON product_stock_movements(reference_type, reference_id)`,

  `CREATE TABLE IF NOT EXISTS purchase_orders (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    po_number TEXT NOT NULL UNIQUE,
    supplier_id TEXT NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
    status TEXT NOT NULL DEFAULT 'ORDERED' CHECK (status IN ('DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CANCELLED')),
    notes TEXT,
    total_estimated_cost REAL NOT NULL DEFAULT 0,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    updated_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,

  `CREATE TABLE IF NOT EXISTS purchase_order_items (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    purchase_order_id TEXT NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
    ingredient_id TEXT NOT NULL REFERENCES ingredients(id) ON DELETE RESTRICT,
    ordered_qty REAL NOT NULL CHECK (ordered_qty > 0),
    received_qty REAL NOT NULL DEFAULT 0 CHECK (received_qty >= 0),
    unit_cost REAL NOT NULL CHECK (unit_cost >= 0)
  )`,

  `CREATE TABLE IF NOT EXISTS goods_receipts (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    purchase_order_id TEXT NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
    receipt_reference TEXT,
    notes TEXT,
    received_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    received_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,

  `CREATE TABLE IF NOT EXISTS ingredient_stock_movements (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    ingredient_id TEXT NOT NULL REFERENCES ingredients(id) ON DELETE RESTRICT,
    movement_type TEXT NOT NULL CHECK (
      movement_type IN (
        'PURCHASE_RECEIPT',
        'SALE_DEDUCTION',
        'SALE_REVERSAL',
        'WASTAGE_EXPIRED',
        'WASTAGE_SPOILED',
        'WASTAGE_PREP',
        'WASTAGE_DAMAGED',
        'STOCK_COUNT_ADJUSTMENT',
        'MANUAL_ADJUSTMENT'
      )
    ),
    quantity_delta REAL NOT NULL,
    unit_cost_snapshot REAL NOT NULL DEFAULT 0,
    balance_after REAL NOT NULL,
    reason TEXT,
    sale_id TEXT REFERENCES sales(id) ON DELETE SET NULL,
    sale_item_id TEXT REFERENCES sale_items(id) ON DELETE SET NULL,
    goods_receipt_id TEXT REFERENCES goods_receipts(id) ON DELETE SET NULL,
    actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    terminal_id TEXT,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,

  `CREATE INDEX IF NOT EXISTS idx_stock_movements_ingredient ON ingredient_stock_movements(ingredient_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_stock_movements_sale ON ingredient_stock_movements(sale_id)`,

  `CREATE TABLE IF NOT EXISTS daily_expenditures (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    client_expense_id TEXT UNIQUE,
    purchased_by_name TEXT NOT NULL,
    description TEXT NOT NULL,
    category TEXT NOT NULL,
    quantity REAL NOT NULL CHECK (quantity > 0),
    unit_of_measure TEXT NOT NULL,
    unit_cost REAL NOT NULL CHECK (unit_cost >= 0),
    total_cost REAL NOT NULL CHECK (total_cost >= 0),
    receipt_reference TEXT,
    notes TEXT,
    status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL' CHECK (status IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED')),
    submitted_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    submitted_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    reviewed_at TEXT,
    review_note TEXT
  )`,

  `CREATE INDEX IF NOT EXISTS idx_daily_expenditures_status ON daily_expenditures(status, submitted_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_daily_expenditures_category ON daily_expenditures(category, submitted_at DESC)`,

  `CREATE TABLE IF NOT EXISTS opening_stock_snapshots (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    snapshot_reason TEXT NOT NULL,
    product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
    product_name TEXT NOT NULL,
    stock_units INTEGER NOT NULL,
    purchase_unit TEXT,
    consumption_unit TEXT,
    scoops_per_packet REAL,
    recorded_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    recorded_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,

  `CREATE INDEX IF NOT EXISTS idx_opening_stock_snapshots_recorded_at ON opening_stock_snapshots(recorded_at DESC)`,

  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    updated_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,

  `CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    action TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id TEXT,
    details TEXT,
    terminal_id TEXT,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,

  `CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_audit_logs_entity_type_id ON audit_logs(entity_type, entity_id)`,

  `CREATE TABLE IF NOT EXISTS pos_devices (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    device_name TEXT NOT NULL,
    terminal_code TEXT NOT NULL,
    device_token_hash TEXT NOT NULL,
    enrolled_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    is_active INTEGER NOT NULL DEFAULT 1,
    revoked_at TEXT,
    revoked_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    last_seen_at TEXT,
    last_sync_at TEXT,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    updated_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,

  `CREATE INDEX IF NOT EXISTS idx_pos_devices_active ON pos_devices(is_active)`,
  `CREATE INDEX IF NOT EXISTS idx_pos_devices_token_hash ON pos_devices(device_token_hash)`,

  `CREATE TABLE IF NOT EXISTS device_offline_enrollments (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    device_id TEXT NOT NULL REFERENCES pos_devices(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    offline_verifier_hash TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    updated_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    UNIQUE(device_id, user_id)
  )`,

  `CREATE INDEX IF NOT EXISTS idx_device_offline_enrollments_device ON device_offline_enrollments(device_id)`,

  `CREATE TABLE IF NOT EXISTS pos_activation_codes (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    code_hash TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL,
    preset_device_name TEXT,
    preset_terminal_code TEXT,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    expires_at TEXT NOT NULL,
    redeemed_at TEXT,
    redeemed_device_id TEXT REFERENCES pos_devices(id) ON DELETE SET NULL,
    revoked_at TEXT,
    revoked_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    activation_request_id TEXT,
    recovery_token_ciphertext TEXT,
    recovery_expires_at TEXT
  )`,

  `CREATE INDEX IF NOT EXISTS idx_pos_activation_codes_expires ON pos_activation_codes(expires_at)`,

  `CREATE TABLE IF NOT EXISTS stock_discrepancies (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    sale_id TEXT REFERENCES sales(id) ON DELETE CASCADE,
    client_tx_id TEXT,
    product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
    flavour_id TEXT REFERENCES flavours(id) ON DELETE SET NULL,
    device_id TEXT REFERENCES pos_devices(id) ON DELETE SET NULL,
    terminal_id TEXT,
    expected_available REAL NOT NULL DEFAULT 0,
    sold_quantity REAL NOT NULL DEFAULT 0,
    shortage_amount REAL NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'ACKNOWLEDGED', 'ADJUSTED')),
    reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    reviewed_at TEXT,
    resolution_notes TEXT,
    stock_movement_id TEXT,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    updated_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,

  `CREATE INDEX IF NOT EXISTS idx_stock_discrepancies_status ON stock_discrepancies(status, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_stock_discrepancies_sale ON stock_discrepancies(sale_id)`,

  `CREATE TABLE IF NOT EXISTS sync_outbox (
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    entity_type TEXT NOT NULL CHECK (
      entity_type IN ('SALE', 'PURCHASE', 'EXPENDITURE', 'SHIFT', 'IN_HOUSE_SETTLEMENT', 'STOCK_ADJUSTMENT')
    ),
    client_tx_id TEXT NOT NULL UNIQUE,
    payload_json TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (
      status IN ('PENDING', 'SYNCING', 'SYNCED', 'CONFLICT', 'FAILED')
    ),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_retry_at TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    synced_at TEXT,
    updated_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,

  `CREATE INDEX IF NOT EXISTS idx_sync_outbox_status ON sync_outbox(status, next_retry_at, created_at)`,

  `CREATE TABLE IF NOT EXISTS sync_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT}
  )`,
];

const PRODUCTS_TABLE_DDL_NO_STOCK_CHECK = `(
    id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
    category_id TEXT NOT NULL REFERENCES categories(id) ON DELETE RESTRICT,
    flavour_id TEXT REFERENCES flavours(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    description TEXT,
    image_url TEXT,
    base_price REAL NOT NULL CHECK (base_price >= 0),
    toppings_price REAL CHECK (toppings_price IS NULL OR toppings_price >= 0),
    plain_enabled INTEGER NOT NULL DEFAULT 1,
    toppings_enabled INTEGER NOT NULL DEFAULT 0,
    stock_units INTEGER NOT NULL DEFAULT 0,
    low_stock_threshold INTEGER NOT NULL DEFAULT 10 CHECK (low_stock_threshold >= 0),
    purchase_unit TEXT NOT NULL DEFAULT 'Packet',
    consumption_unit TEXT NOT NULL DEFAULT 'Scoop',
    scoops_per_packet REAL NOT NULL DEFAULT 1 CHECK (scoops_per_packet > 0),
    last_purchase_cost REAL DEFAULT 0,
    is_active INTEGER NOT NULL DEFAULT 1,
    archived_at TEXT,
    archived_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    archive_reason TEXT,
    created_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    updated_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
    UNIQUE(category_id, name)
  )`;

export async function migrateProductsRemoveNonNegativeStockCheck(db: DbPool): Promise<boolean> {
  const tableRes = await db.query<{ sql: string | null }>(
    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'products'`
  );
  const currentSql = tableRes.rows[0]?.sql || '';
  if (!/CHECK\s*\(\s*stock_units\s*>=\s*0\s*\)/i.test(currentSql)) {
    return false;
  }

  const indexRes = await db.query<{ sql: string | null }>(
    `SELECT sql FROM sqlite_master WHERE tbl_name = 'products' AND type = 'index' AND sql IS NOT NULL`
  );
  const indexDdls = indexRes.rows.map((r) => r.sql).filter((s): s is string => Boolean(s));

  const colsRes = await db.query<{ name: string }>(`PRAGMA table_info('products')`);
  const colNames = colsRes.rows.map((r) => r.name);
  const colList = colNames.map((c) => `"${c}"`).join(', ');

  await db.exec('PRAGMA foreign_keys = OFF');
  try {
    await db.transaction(async (tx) => {
      await tx.query('DROP TABLE IF EXISTS products_migration_new');
      await tx.query(`CREATE TABLE products_migration_new ${PRODUCTS_TABLE_DDL_NO_STOCK_CHECK}`);
      await tx.query(`INSERT INTO products_migration_new (${colList}) SELECT ${colList} FROM products`);
      await tx.query('DROP TABLE products');
      await tx.query('ALTER TABLE products_migration_new RENAME TO products');
      for (const idxSql of indexDdls) {
        await tx.query(idxSql);
      }
    });
  } finally {
    await db.exec('PRAGMA foreign_keys = ON');
  }

  const fkCheck = await db.query<{ table: string; rowid: number; parent: string; fkid: number }>(
    'PRAGMA foreign_key_check'
  );
  if (fkCheck.rows.length > 0) {
    throw new Error(`SQLite foreign_key_check failed after products migration: ${JSON.stringify(fkCheck.rows)}`);
  }
  return true;
}

async function migrateShiftsAdminVerification(db: DbPool): Promise<boolean> {
  const tableRes = await db.query<{ sql: string }>(
    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'shifts'`
  );
  const existingSql = tableRes.rows[0]?.sql || '';
  if (!existingSql || existingSql.includes('PENDING_ADMIN_APPROVAL')) {
    return false;
  }

  const colRes = await db.query<{ name: string }>(`PRAGMA table_info(shifts)`);
  const existingCols = colRes.rows.map((r) => r.name);
  const colList = existingCols.map((c) => `"${c}"`).join(', ');

  await db.exec('PRAGMA foreign_keys = OFF');
  try {
    await db.transaction(async (tx) => {
      await tx.query(`CREATE TABLE shifts_migration_new (
        id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT},
        cashier_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        terminal_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'PENDING_ADMIN_APPROVAL', 'CLOSED', 'RECONCILED', 'REJECTED')),
        opening_float REAL NOT NULL DEFAULT 0 CHECK (opening_float >= 0),
        opened_at TEXT NOT NULL DEFAULT ${NOW_DEFAULT},
        closed_at TEXT,
        actual_closing_cash REAL,
        expected_closing_cash REAL,
        cash_variance REAL,
        closing_notes TEXT,
        reconciled_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        reconciled_at TEXT,
        reconciliation_notes TEXT,
        approval_status TEXT,
        approved_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        approved_at TEXT,
        approval_notes TEXT,
        rejected_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        rejected_at TEXT,
        rejection_reason TEXT,
        cash_sales_total REAL,
        cash_refunds_total REAL,
        cash_movements_net REAL
      )`);
      await tx.query(`INSERT INTO shifts_migration_new (${colList}) SELECT ${colList} FROM shifts`);
      await tx.query('DROP TABLE shifts');
      await tx.query('ALTER TABLE shifts_migration_new RENAME TO shifts');
      await tx.query('CREATE INDEX IF NOT EXISTS idx_shifts_cashier_status ON shifts(cashier_id, status)');
      await tx.query('CREATE INDEX IF NOT EXISTS idx_shifts_status_opened ON shifts(status, opened_at DESC)');
      await tx.query(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_shifts_one_open_per_cashier ON shifts(cashier_id) WHERE status = 'OPEN'`
      );
    });
  } finally {
    await db.exec('PRAGMA foreign_keys = ON');
  }

  const fkCheck = await db.query<{ table: string; rowid: number; parent: string; fkid: number }>(
    'PRAGMA foreign_key_check'
  );
  if (fkCheck.rows.length > 0) {
    throw new Error(`SQLite foreign_key_check failed after shifts migration: ${JSON.stringify(fkCheck.rows)}`);
  }
  return true;
}

async function migrateProductSellingOptions(db: DbPool): Promise<void> {
  const colRes = await db.query<{ name: string }>(`PRAGMA table_info(products)`);
  const existingCols = new Set(colRes.rows.map((r) => r.name));
  let addedToppingsCol = false;
  if (!existingCols.has('plain_enabled')) {
    await db.exec(`ALTER TABLE products ADD COLUMN plain_enabled INTEGER NOT NULL DEFAULT 1`);
  }
  if (!existingCols.has('toppings_enabled')) {
    await db.exec(`ALTER TABLE products ADD COLUMN toppings_enabled INTEGER NOT NULL DEFAULT 0`);
    addedToppingsCol = true;
  }
  if (addedToppingsCol) {
    await db.query(
      `UPDATE products
       SET toppings_enabled = 1
       WHERE toppings_price IS NOT NULL
         AND toppings_enabled = 0
         AND EXISTS (
           SELECT 1 FROM categories c WHERE c.id = products.category_id AND c.has_toppings_option = 1
         )`
    );
  }
}

export async function isSqliteSchemaAndSeedReady(db: DbPool): Promise<boolean> {
  try {
    const migrationsTable = await db.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'"
    );
    if (migrationsTable.rows.length === 0) return false;

    const existing = await db.query<{ filename: string }>(
      'SELECT filename FROM schema_migrations'
    );
    const existingSet = new Set(existing.rows.map((r) => r.filename));
    for (const filename of APPLIED_MIGRATION_FILENAMES) {
      if (!existingSet.has(filename)) return false;
    }

    const productsCount = await db.query<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM products');
    const categoriesCount = await db.query<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM categories');
    return Number(productsCount.rows[0]?.cnt ?? 0) > 0 && Number(categoriesCount.rows[0]?.cnt ?? 0) > 0;
  } catch {
    return false;
  }
}

export async function runSqliteMigrations(db: DbPool): Promise<void> {
  await db.transaction(async (tx) => {
    for (const ddl of SQLITE_DDL_STATEMENTS) {
      await tx.query(ddl);
    }

    for (const filename of APPLIED_MIGRATION_FILENAMES) {
      await tx.query(
        'INSERT OR IGNORE INTO schema_migrations (filename) VALUES ($1)',
        [filename]
      );
    }
  });

  await migrateProductsRemoveNonNegativeStockCheck(db);
  await migrateProductSellingOptions(db);
  await migrateShiftsAdminVerification(db);
}
