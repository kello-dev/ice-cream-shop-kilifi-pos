import { v4 as uuidv4 } from 'uuid';
import { DbPool, getDb } from '../db/pool.js';
import { AuthenticatedUser } from '../middleware/auth.js';
import { recordAudit } from '../utils/audit.js';
import {
  computeSalePayloadHash,
  isAuthorizerActiveAndPrivileged,
  verifyDiscountAuthToken,
  verifyLegacySalePayloadMatch,
} from '../utils/discountAuth.js';
import { isMpesaRefUsed, lockMpesaRef, normalizeAndValidateMpesaRef } from '../utils/mpesaRef.js';
import { normalizeKenyanPhone } from '../utils/phone.js';
import { deductRecipeIngredientsForSale } from './inventoryService.js';

export interface SaleItemInput {
  productId: string;
  flavourId?: string | null;
  hasToppings?: boolean;
  quantity: number;
  unitPrice?: number;
}

export type MpesaMode = 'PAYBILL_MANUAL' | 'SEND_MONEY';

export interface PaymentLegInput {
  clientPaymentId?: string;
  method: 'CASH' | 'MPESA' | 'IN_HOUSE';
  amount: number;
  amountTendered?: number;
  transactionReference?: string;
  mpesaPhone?: string;
  mpesaMode?: MpesaMode;
  inHousePerson?: string;
  inHouseStatus?: 'PAID' | 'UNPAID';
  inHousePaidMethod?: 'CASH' | 'MPESA';
}

export interface SplitAllocationInput {
  clientAllocationId?: string;
  splitMode: 'EQUAL' | 'CUSTOM' | 'ITEM_BASED';
  customerLabel: string;
  allocatedAmount: number;
  assignedItems?: Array<{
    productId: string;
    productName?: string;
    flavourId?: string | null;
    quantity: number;
    unitPrice?: number;
    lineTotal: number;
  }>;
  paymentLegIndex?: number;
}

export interface CreateSaleInput {
  clientTxId?: string;
  receiptNumber?: string;
  openOrderId?: string;
  terminalId: string;
  items: SaleItemInput[];
  discountAmount?: number;
  discountReason?: string;
  discountAuthorizedBy?: string | null;
  discountAuthToken?: string;
  // Support either split payments array OR legacy single paymentMethod
  payments?: PaymentLegInput[];
  splitAllocations?: SplitAllocationInput[];
  paymentMethod?: 'CASH' | 'MPESA' | 'IN_HOUSE';
  mpesaMode?: MpesaMode;
  amountTendered?: number;
  transactionReference?: string;
  mpesaPhone?: string;
  inHousePerson?: string;
  inHouseStatus?: 'PAID' | 'UNPAID';
  inHousePaidMethod?: 'CASH' | 'MPESA';
  createdOffline?: boolean;
  isTrustedDeviceOfflineSync?: boolean;
  deviceId?: string | null;
  soldAt?: string;
}

export class ServiceError extends Error {
  constructor(
    public statusCode: number,
    message: string,
    public code?: string
  ) {
    super(message);
  }
}

export async function processSale(
  input: CreateSaleInput,
  actor: AuthenticatedUser,
  db: DbPool = getDb()
) {
  const clientTxId = input.clientTxId || uuidv4();

  const paymentLegs: PaymentLegInput[] =
    input.payments && input.payments.length > 0
      ? input.payments
      : input.paymentMethod
      ? [
          {
            method: input.paymentMethod,
            amount: 0, // filled with totalAmount below
            amountTendered: input.amountTendered,
            transactionReference: input.transactionReference,
            mpesaPhone: input.mpesaPhone,
            mpesaMode: input.mpesaMode,
            inHousePerson: input.inHousePerson,
            inHouseStatus: input.inHouseStatus,
            inHousePaidMethod: input.inHousePaidMethod,
          },
        ]
      : [];

  if (paymentLegs.length === 0) {
    throw new ServiceError(400, 'At least one payment method is required');
  }

  const hashInput = {
    terminalId: input.terminalId,
    openOrderId: input.openOrderId ?? null,
    discountAmount: Number(input.discountAmount || 0),
    discountReason: input.discountReason ?? null,
    items: input.items,
    paymentLegs,
    splitAllocations: input.splitAllocations,
  };
  const payloadHash = computeSalePayloadHash(hashInput);

  // 1. Idempotency & payload integrity check
  const existingSaleRes = await db.query('SELECT * FROM sales WHERE client_tx_id = $1', [clientTxId]);
  if (existingSaleRes.rows[0]) {
    const existingSale = existingSaleRes.rows[0];
    if (existingSale.cashier_id !== actor.id) {
      throw new ServiceError(409, 'Transaction ID belongs to another cashier');
    }
    const [itemsRes, paymentsRes] = await Promise.all([
      db.query('SELECT * FROM sale_items WHERE sale_id = $1', [existingSale.id]),
      db.query('SELECT * FROM payments WHERE sale_id = $1', [existingSale.id]),
    ]);
    if (existingSale.payload_hash) {
      if (existingSale.payload_hash !== payloadHash) {
        throw new ServiceError(409, 'Transaction ID reused with modified payload');
      }
    } else {
      const legacyMatches = verifyLegacySalePayloadMatch(
        existingSale,
        itemsRes.rows,
        paymentsRes.rows,
        hashInput
      );
      if (!legacyMatches) {
        throw new ServiceError(409, 'Transaction ID reused with modified payload');
      }
    }
    return {
      sale: existingSale,
      items: itemsRes.rows,
      payments: paymentsRes.rows,
      deduplicated: true,
    };
  }

  if (paymentLegs.some((p) => (p.method as string) === 'CARD')) {
    throw new ServiceError(400, 'CARD payments are disabled. Supported methods: CASH, MPESA, IN_HOUSE.');
  }

  for (const leg of paymentLegs) {
    if (leg.method === 'IN_HOUSE' && (!leg.inHousePerson || !leg.inHousePerson.trim())) {
      throw new ServiceError(400, 'Person responsible name is required for IN-HOUSE consumption');
    }
  }

  // Validate & normalize Kenyan phone numbers before opening DB transaction
  for (const leg of paymentLegs) {
    if (leg.method === 'MPESA') {
      if ((leg.mpesaMode as string) === 'PAYBILL_STK') {
        throw new ServiceError(
          400,
          'M-Pesa STK Push (PAYBILL_STK) is disabled. Use manual confirmation (PAYBILL_MANUAL or SEND_MONEY).'
        );
      }
      const mode: MpesaMode = leg.mpesaMode ?? 'PAYBILL_MANUAL';
      leg.mpesaMode = mode;
      if (leg.mpesaPhone) {
        try {
          leg.mpesaPhone = normalizeKenyanPhone(leg.mpesaPhone);
        } catch (err: any) {
          throw new ServiceError(400, err.message);
        }
      }
    }
  }

  // 2. Discount authorization is validated & consumed atomically inside db.transaction below
  const discountAmount = Number(input.discountAmount || 0);

  // 3. Load tax config
  const taxSettingRes = await db.query<{ value: { rate: number; inclusive: boolean } }>(
    `SELECT value FROM settings WHERE key = 'tax_config'`
  );
  const taxConfig = taxSettingRes.rows[0]?.value ?? { rate: 0, inclusive: true };
  const taxRate = Number(taxConfig.rate || 0);

  // 4. Execute transactional sale creation
  const result = await db.transaction(async (tx) => {
    let lockedOrder: {
      id: string;
      status: string;
      cashier_id: string;
      discount_amount: string;
      discount_authorized_by: string | null;
      discount_authorization_jti: string | null;
    } | null = null;

    if (input.openOrderId) {
      const ordRes = await tx.query<{
        id: string;
        status: string;
        cashier_id: string;
        discount_amount: string;
        discount_authorized_by: string | null;
        discount_authorization_jti: string | null;
      }>(
        `SELECT id, status, cashier_id, discount_amount, discount_authorized_by, discount_authorization_jti
         FROM open_orders WHERE id = $1 FOR UPDATE`,
        [input.openOrderId]
      );
      const ord = ordRes.rows[0];
      if (!ord) throw new ServiceError(404, 'Open order not found');
      if (ord.status === 'COMPLETED') {
        throw new ServiceError(409, 'This open order has already been completed and paid');
      }
      if (ord.status === 'CANCELLED') {
        throw new ServiceError(400, 'Cannot complete a cancelled order');
      }
      if (actor.role === 'CASHIER' && ord.cashier_id !== actor.id) {
        throw new ServiceError(403, 'Cannot complete another cashier active order');
      }
      lockedOrder = ord;
    }

    let discountAuthorizerId: string | null = null;
    let consumedDiscountJti: string | null = null;

    if (discountAmount > 0) {
      if (actor.role === 'ADMIN' || actor.can_authorize_discounts) {
        if (lockedOrder?.discount_authorization_jti) {
          await tx.query(
            `UPDATE discount_authorizations
             SET revoked_at = NOW()
             WHERE jti = $1 AND bound_order_id = $2 AND consumed_at IS NULL AND revoked_at IS NULL`,
            [lockedOrder.discount_authorization_jti, lockedOrder.id]
          );
        }
        discountAuthorizerId = actor.id;
      } else if (!lockedOrder) {
        // Direct or offline sale by CASHIER: strict SALE token bound to clientTxId
        if (!input.discountAuthToken) {
          throw new ServiceError(
            403,
            'Discount authorization token is required',
            'NEEDS_DISCOUNT_APPROVAL'
          );
        }
        const claims = verifyDiscountAuthToken(input.discountAuthToken);
        if (
          !claims ||
          claims.targetType !== 'SALE' ||
          claims.clientTxId !== clientTxId ||
          claims.cashierId !== actor.id ||
          discountAmount > claims.maxDiscountAmount
        ) {
          throw new ServiceError(
            403,
            'Discount authorization token is invalid, expired, or does not match this sale',
            'NEEDS_DISCOUNT_APPROVAL'
          );
        }
        if (!(await isAuthorizerActiveAndPrivileged(tx, claims.authorizerId))) {
          throw new ServiceError(
            403,
            'Discount authorizer account is inactive or lacks permission',
            'NEEDS_DISCOUNT_APPROVAL'
          );
        }
        const consumeRes = await tx.query<{ jti: string }>(
          `UPDATE discount_authorizations
           SET consumed_at = NOW()
           WHERE jti = $1
             AND target_type = 'SALE'
             AND bound_client_tx_id = $2
             AND bound_order_id IS NULL
             AND cashier_id = $3
             AND authorizer_id = $4
             AND max_discount_amount >= $5
             AND expires_at > NOW()
             AND consumed_at IS NULL
             AND revoked_at IS NULL
           RETURNING jti`,
          [claims.jti, clientTxId, actor.id, claims.authorizerId, discountAmount]
        );
        if ((consumeRes.rowCount ?? 0) === 0) {
          throw new ServiceError(
            403,
            'Discount authorization is expired, revoked, or already used',
            'NEEDS_DISCOUNT_APPROVAL'
          );
        }
        discountAuthorizerId = claims.authorizerId;
        consumedDiscountJti = claims.jti;
      } else if (input.discountAuthToken) {
        // Fresh ORDER token presented at held-order checkout: revoke replaced, bind, then consume
        const claims = verifyDiscountAuthToken(input.discountAuthToken);
        if (
          !claims ||
          claims.targetType !== 'ORDER' ||
          claims.orderId !== lockedOrder.id ||
          claims.cashierId !== actor.id ||
          discountAmount > claims.maxDiscountAmount
        ) {
          throw new ServiceError(
            403,
            'Order discount authorization token is invalid, expired, or mismatched',
            'NEEDS_DISCOUNT_APPROVAL'
          );
        }
        if (!(await isAuthorizerActiveAndPrivileged(tx, claims.authorizerId))) {
          throw new ServiceError(
            403,
            'Discount authorizer account is inactive or lacks permission',
            'NEEDS_DISCOUNT_APPROVAL'
          );
        }

        const jtisToLock = [lockedOrder.discount_authorization_jti, claims.jti]
          .filter((v): v is string => Boolean(v))
          .sort();
        if (jtisToLock.length > 0) {
          await tx.query('SELECT jti FROM discount_authorizations WHERE jti = ANY($1::uuid[]) FOR UPDATE', [
            jtisToLock,
          ]);
        }

        if (lockedOrder.discount_authorization_jti && lockedOrder.discount_authorization_jti !== claims.jti) {
          await tx.query(
            `UPDATE discount_authorizations
             SET revoked_at = NOW()
             WHERE jti = $1 AND bound_order_id = $2 AND consumed_at IS NULL AND revoked_at IS NULL`,
            [lockedOrder.discount_authorization_jti, lockedOrder.id]
          );
        }

        const bindRes = await tx.query<{ jti: string }>(
          `UPDATE discount_authorizations
           SET bound_order_id = $1, order_was_bound = TRUE
           WHERE jti = $2
             AND target_type = 'ORDER'
             AND bound_order_id IS NULL
             AND bound_client_tx_id IS NULL
             AND cashier_id = $3
             AND authorizer_id = $4
             AND max_discount_amount >= $5
             AND expires_at > NOW()
             AND consumed_at IS NULL
             AND revoked_at IS NULL
           RETURNING jti`,
          [lockedOrder.id, claims.jti, actor.id, claims.authorizerId, discountAmount]
        );
        if ((bindRes.rowCount ?? 0) === 0) {
          throw new ServiceError(
            403,
            'Order discount authorization is expired, revoked, or already bound',
            'NEEDS_DISCOUNT_APPROVAL'
          );
        }

        await tx.query(
          `UPDATE open_orders
           SET discount_authorization_jti = $1, discount_authorized_by = $2
           WHERE id = $3`,
          [claims.jti, claims.authorizerId, lockedOrder.id]
        );

        const consumeRes = await tx.query<{ jti: string }>(
          `UPDATE discount_authorizations
           SET consumed_at = NOW()
           WHERE jti = $1
             AND target_type = 'ORDER'
             AND bound_order_id = $2
             AND bound_client_tx_id IS NULL
             AND consumed_at IS NULL
             AND revoked_at IS NULL
           RETURNING jti`,
          [claims.jti, lockedOrder.id]
        );
        if ((consumeRes.rowCount ?? 0) === 0) {
          throw new ServiceError(403, 'Failed to consume order discount authorization');
        }
        discountAuthorizerId = claims.authorizerId;
        consumedDiscountJti = claims.jti;
      } else {
        // Prefer existing bound authorization on the held order
        if (!lockedOrder.discount_authorization_jti || discountAmount > Number(lockedOrder.discount_amount || 0)) {
          throw new ServiceError(
            403,
            'Fresh order discount authorization token is required',
            'NEEDS_DISCOUNT_APPROVAL'
          );
        }
        const authRowRes = await tx.query<{ authorizer_id: string }>(
          `SELECT authorizer_id FROM discount_authorizations WHERE jti = $1 FOR UPDATE`,
          [lockedOrder.discount_authorization_jti]
        );
        const authRow = authRowRes.rows[0];
        if (!authRow || !(await isAuthorizerActiveAndPrivileged(tx, authRow.authorizer_id))) {
          throw new ServiceError(
            403,
            'Discount authorizer account is inactive or lacks permission',
            'NEEDS_DISCOUNT_APPROVAL'
          );
        }
        const consumeRes = await tx.query<{ jti: string }>(
          `UPDATE discount_authorizations
           SET consumed_at = NOW()
           WHERE jti = $1
             AND target_type = 'ORDER'
             AND bound_order_id = $2
             AND bound_client_tx_id IS NULL
             AND cashier_id = $3
             AND authorizer_id = $4
             AND max_discount_amount >= $5
             AND expires_at > NOW()
             AND consumed_at IS NULL
             AND revoked_at IS NULL
           RETURNING jti`,
          [
            lockedOrder.discount_authorization_jti,
            lockedOrder.id,
            actor.id,
            authRow.authorizer_id,
            discountAmount,
          ]
        );
        if ((consumeRes.rowCount ?? 0) === 0) {
          throw new ServiceError(
            403,
            'Held order discount authorization has expired or was already used; fresh approval required',
            'NEEDS_DISCOUNT_APPROVAL'
          );
        }
        discountAuthorizerId = authRow.authorizer_id;
        consumedDiscountJti = lockedOrder.discount_authorization_jti;
      }
    }

    // Validate, normalize, lock, and deduplicate any M-Pesa transaction references before stock/sale mutations
    const mpesaRefsInBatch = new Set<string>();
    for (const leg of paymentLegs) {
      const isMpesaRefLeg =
        leg.method === 'MPESA' ||
        (leg.method === 'IN_HOUSE' &&
          leg.inHouseStatus === 'PAID' &&
          (leg.inHousePaidMethod ?? 'CASH') === 'MPESA');
      if (isMpesaRefLeg && leg.transactionReference !== undefined) {
        const normalized = normalizeAndValidateMpesaRef(leg.transactionReference);
        if (!normalized) {
          throw new ServiceError(
            400,
            'Invalid M-Pesa transaction reference format (use 5–64 alphanumeric characters, hyphens, or underscores)'
          );
        }
        if (mpesaRefsInBatch.has(normalized)) {
          throw new ServiceError(
            409,
            `Duplicate M-Pesa transaction reference ${normalized} in payment legs`
          );
        }
        mpesaRefsInBatch.add(normalized);
        leg.transactionReference = normalized;
      } else if (leg.transactionReference !== undefined) {
        leg.transactionReference = leg.transactionReference.trim() || undefined;
      }
    }
    for (const ref of [...mpesaRefsInBatch].sort()) {
      await lockMpesaRef(tx, ref);
      if (await isMpesaRefUsed(tx, ref)) {
        throw new ServiceError(409, `M-Pesa transaction reference ${ref} has already been used`);
      }
    }

    let subtotal = 0;
    const syncNotes: string[] = [];
    const resolvedItems: Array<{
      productId: string;
      productName: string;
      categoryName: string;
      flavourId: string | null;
      flavourName: string | null;
      hasToppings: boolean;
      quantity: number;
      unitPrice: number;
      lineTotal: number;
      recipeVersionId: string | null;
      recipeCostPerServing: number | null;
      stockDelta: number;
      stockBalanceAfter: number;
    }> = [];

    const isHybridLocal = process.env.HYBRID_LOCAL_MODE === 'true';
    const pendingDiscrepancies: Array<{
      productId: string;
      flavourId: string | null;
      expectedAvailable: number;
      soldQuantity: number;
      shortageAmount: number;
    }> = [];

    let requiresPriceReductionAuthAmount = 0;
    const orderedItems = [...input.items].sort((a, b) => a.productId.localeCompare(b.productId));

    for (const item of orderedItems) {
      const prodRes = await tx.query<{
        id: string;
        name: string;
        base_price: string;
        toppings_price: string | null;
        plain_enabled?: boolean;
        toppings_enabled?: boolean;
        category_name: string;
        has_toppings_option: boolean;
        requires_flavour: boolean;
        flavour_id: string | null;
        flavour_name: string | null;
        stock_units: number;
        is_active: boolean;
        updated_at: string | Date | null;
      }>(
        `SELECT p.id, p.name, p.base_price, p.toppings_price, p.plain_enabled, p.toppings_enabled,
                p.flavour_id, p.stock_units, p.is_active, p.updated_at,
                c.name AS category_name, c.has_toppings_option, c.requires_flavour,
                f.name AS flavour_name
         FROM products p
         JOIN categories c ON c.id = p.category_id
         LEFT JOIN flavours f ON f.id = p.flavour_id
         WHERE p.id = $1
         FOR UPDATE OF p`,
        [item.productId]
      );

      const prod = prodRes.rows[0];
      if (!prod) {
        throw new ServiceError(400, `Product not found: ${item.productId}`);
      }
      if (!input.createdOffline && !prod.is_active) {
        throw new ServiceError(400, `${prod.name} is archived and cannot be sold`);
      }
      if (!input.createdOffline && !isHybridLocal && prod.stock_units < item.quantity) {
        throw new ServiceError(
          400,
          prod.stock_units <= 0
            ? `${prod.name} is OUT OF STOCK`
            : `${prod.name} has insufficient stock`
        );
      }

      const plainEnabled = prod.plain_enabled !== undefined ? Boolean(prod.plain_enabled) : true;
      const toppingsEnabled =
        prod.toppings_enabled !== undefined
          ? Boolean(prod.toppings_enabled)
          : Boolean(prod.has_toppings_option && prod.toppings_price !== null);
      const hasToppings =
        !plainEnabled && toppingsEnabled && prod.toppings_price !== null
          ? true
          : Boolean(item.hasToppings && toppingsEnabled && prod.toppings_price !== null);
      const catalogUnitPrice = hasToppings ? Number(prod.toppings_price) : Number(prod.base_price);

      let unitPrice = catalogUnitPrice;
      if (input.createdOffline && item.unitPrice !== undefined && Number(item.unitPrice) !== catalogUnitPrice) {
        const suppliedPrice = Number(item.unitPrice);
        if (!Number.isFinite(suppliedPrice) || suppliedPrice < 0) {
          throw new ServiceError(400, `Invalid unit price for ${prod.name}`);
        }
        const isPrivilegedActor = actor.role === 'ADMIN' || actor.can_authorize_discounts;
        const priceReductionPerUnit = Number((catalogUnitPrice - suppliedPrice).toFixed(2));
        if (priceReductionPerUnit > 0 && !isPrivilegedActor) {
          if (!input.isTrustedDeviceOfflineSync) {
            if (!input.discountAuthToken) {
              throw new ServiceError(403, `Unauthorized price reduction for ${prod.name}`);
            }
            requiresPriceReductionAuthAmount = Number(
              (requiresPriceReductionAuthAmount + priceReductionPerUnit * item.quantity).toFixed(2)
            );
          } else {
            const soldAtMs = input.soldAt ? Date.parse(String(input.soldAt)) : NaN;
            const prodUpdatedMs = prod.updated_at ? new Date(prod.updated_at).getTime() : NaN;
            const catalogUpdatedAfterSale =
              Number.isFinite(soldAtMs) && Number.isFinite(prodUpdatedMs) && prodUpdatedMs > soldAtMs;
            const isNominalOrSevereOverride =
              suppliedPrice === 0 ||
              (catalogUnitPrice >= 5 && suppliedPrice < 1) ||
              (!catalogUpdatedAfterSale && suppliedPrice < catalogUnitPrice * 0.5);

            if (isNominalOrSevereOverride && !input.discountAuthToken) {
              throw new ServiceError(
                403,
                `Price reduction (${prod.name}) requires discount authorization`,
                'NEEDS_DISCOUNT_APPROVAL'
              );
            }
            if (input.discountAuthToken) {
              requiresPriceReductionAuthAmount = Number(
                (requiresPriceReductionAuthAmount + priceReductionPerUnit * item.quantity).toFixed(2)
              );
            }
          }
        }
        unitPrice = suppliedPrice;
        syncNotes.push(
          `Price drift on ${prod.name}: offline KSh ${unitPrice} vs catalog KSh ${catalogUnitPrice}`
        );
      }

      const flavourId = prod.flavour_id ?? item.flavourId ?? null;
      let flavourName = prod.flavour_name ?? null;
      if (flavourId && !prod.flavour_id) {
        const flavRes = await tx.query<{ id: string; name: string }>(
          'SELECT id, name FROM flavours WHERE id = $1 FOR UPDATE',
          [flavourId]
        );
        if (!flavRes.rows[0]) {
          throw new ServiceError(400, `Flavour not found: ${flavourId}`);
        }
        flavourName = flavRes.rows[0].name;
      }

      // Snapshot active recipe version & cost at time of sale
      const recipeRes = await tx.query<{
        active_version_id: string | null;
        cost_per_serving: string | null;
      }>(
        `SELECT r.active_version_id, rv.cost_per_serving
         FROM recipes r
         LEFT JOIN recipe_versions rv ON rv.id = r.active_version_id
         WHERE r.product_id = $1 AND r.is_active = TRUE
         LIMIT 1`,
        [prod.id]
      );
      const recipeVersionId = recipeRes.rows[0]?.active_version_id ?? null;
      const recipeCostPerServing =
        recipeRes.rows[0]?.cost_per_serving !== null && recipeRes.rows[0]?.cost_per_serving !== undefined
          ? Number(recipeRes.rows[0].cost_per_serving)
          : null;

      const lineTotal = Number((unitPrice * item.quantity).toFixed(2));
      subtotal += lineTotal;

      if (Number(prod.stock_units) < item.quantity && (input.createdOffline || isHybridLocal)) {
        syncNotes.push(`Low/negative stock reconciliation on ${prod.name}`);
        if (input.createdOffline && !isHybridLocal) {
          const expectedAvailable = Number(prod.stock_units);
          const shortageAmount = Number(
            (item.quantity - Math.max(0, expectedAvailable)).toFixed(4)
          );
          pendingDiscrepancies.push({
            productId: prod.id,
            flavourId,
            expectedAvailable,
            soldQuantity: item.quantity,
            shortageAmount,
          });
        }
      }
      const updProdSql = isHybridLocal
        ? 'UPDATE products SET stock_units = stock_units - $1, updated_at = NOW() WHERE id = $2 RETURNING stock_units'
        : 'UPDATE products SET stock_units = GREATEST(stock_units - $1, 0), updated_at = NOW() WHERE id = $2 RETURNING stock_units';
      const updProdRes = await tx.query<{ stock_units: number }>(
        updProdSql,
        [item.quantity, prod.id]
      );
      const nextStockUnits = Number(updProdRes.rows[0]?.stock_units ?? 0);
      const actualDelta = nextStockUnits - Number(prod.stock_units);

      resolvedItems.push({
        productId: prod.id,
        productName: prod.name,
        categoryName: prod.category_name,
        flavourId,
        flavourName,
        hasToppings,
        quantity: item.quantity,
        unitPrice,
        lineTotal,
        recipeVersionId,
        recipeCostPerServing,
        stockDelta: actualDelta,
        stockBalanceAfter: nextStockUnits,
      });
      if (flavourId) {
        const updFlavSql = isHybridLocal
          ? 'UPDATE flavours SET stock_units = stock_units - $1, updated_at = NOW() WHERE id = $2'
          : 'UPDATE flavours SET stock_units = GREATEST(stock_units - $1, 0), updated_at = NOW() WHERE id = $2';
        await tx.query(updFlavSql, [item.quantity, flavourId]);
      }
    }

    if (requiresPriceReductionAuthAmount > 0) {
      const effectiveReduction = Number((discountAmount + requiresPriceReductionAuthAmount).toFixed(2));
      const claims = input.discountAuthToken ? verifyDiscountAuthToken(input.discountAuthToken) : null;
      if (
        !claims ||
        claims.targetType !== 'SALE' ||
        claims.clientTxId !== clientTxId ||
        claims.cashierId !== actor.id ||
        effectiveReduction > claims.maxDiscountAmount
      ) {
        throw new ServiceError(
          403,
          'Price reduction exceeds or lacks valid discount authorization',
          input.isTrustedDeviceOfflineSync ? 'NEEDS_DISCOUNT_APPROVAL' : undefined
        );
      }
      if (!consumedDiscountJti) {
        if (!(await isAuthorizerActiveAndPrivileged(tx, claims.authorizerId))) {
          throw new ServiceError(
            403,
            'Discount authorizer account is inactive or lacks permission',
            input.isTrustedDeviceOfflineSync ? 'NEEDS_DISCOUNT_APPROVAL' : undefined
          );
        }
        const consumeRes = await tx.query<{ jti: string }>(
          `UPDATE discount_authorizations
           SET consumed_at = NOW()
           WHERE jti = $1
             AND target_type = 'SALE'
             AND bound_client_tx_id = $2
             AND bound_order_id IS NULL
             AND cashier_id = $3
             AND authorizer_id = $4
             AND max_discount_amount >= $5
             AND expires_at > NOW()
             AND consumed_at IS NULL
             AND revoked_at IS NULL
           RETURNING jti`,
          [claims.jti, clientTxId, actor.id, claims.authorizerId, effectiveReduction]
        );
        if ((consumeRes.rowCount ?? 0) === 0) {
          throw new ServiceError(
            403,
            'Discount authorization is expired, revoked, or already used',
            input.isTrustedDeviceOfflineSync ? 'NEEDS_DISCOUNT_APPROVAL' : undefined
          );
        }
        discountAuthorizerId = claims.authorizerId;
        consumedDiscountJti = claims.jti;
      }
    }

    if (discountAmount > subtotal) {
      throw new ServiceError(400, 'Discount cannot exceed subtotal');
    }

    const netAfterDiscount = Number((subtotal - discountAmount).toFixed(2));
    const taxAmount =
      taxRate > 0
        ? taxConfig.inclusive
          ? Number((netAfterDiscount - netAfterDiscount / (1 + taxRate / 100)).toFixed(2))
          : Number(((netAfterDiscount * taxRate) / 100).toFixed(2))
        : 0;
    const totalAmount = taxConfig.inclusive
      ? netAfterDiscount
      : Number((netAfterDiscount + taxAmount).toFixed(2));

    // Normalize single legacy payment amount
    if (!input.payments && paymentLegs.length === 1) {
      paymentLegs[0].amount = totalAmount;
    }

    const totalAllocated = Number(
      paymentLegs.reduce((sum, leg) => sum + Number(leg.amount), 0).toFixed(2)
    );
    if (totalAllocated < totalAmount - 0.01) {
      throw new ServiceError(
        400,
        `Payment allocation (KSh ${totalAllocated}) is less than total due (KSh ${totalAmount})`
      );
    }
    if (totalAllocated > totalAmount + 0.01) {
      throw new ServiceError(
        400,
        `Payment allocation (KSh ${totalAllocated}) exceeds total due (KSh ${totalAmount})`
      );
    }

    if (input.splitAllocations && input.splitAllocations.length > 0) {
      const splitSum = Number(
        input.splitAllocations.reduce((s, a) => s + Number(a.allocatedAmount), 0).toFixed(2)
      );
      if (Math.abs(splitSum - totalAmount) > 0.01) {
        throw new ServiceError(
          400,
          `Customer split allocations (KSh ${splitSum}) must equal sale total (KSh ${totalAmount})`
        );
      }
    }

    // Attach open shift if cashier has one open
    const shiftRes = await tx.query<{ id: string }>(
      `SELECT id FROM shifts WHERE cashier_id = $1 AND status = 'OPEN' ORDER BY opened_at DESC LIMIT 1`,
      [actor.id]
    );
    const activeShiftId = shiftRes.rows[0]?.id ?? null;

    const receiptNumber =
      input.receiptNumber ||
      `KLF-${input.terminalId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 6).toUpperCase() || 'POS'}-${Date.now().toString(36).toUpperCase()}-${Math.floor(1000 + Math.random() * 9000)}`;

    const settledImmediate = Number(
      paymentLegs
        .filter((p) => p.method === 'CASH' || p.method === 'IN_HOUSE')
        .reduce((s, p) => s + Number(p.amount), 0)
        .toFixed(2)
    );
    const saleStatus = settledImmediate >= totalAmount - 0.01 ? 'COMPLETED' : 'PENDING_PAYMENT';
    const syncStatus = syncNotes.length > 0 ? 'CONFLICT' : 'SYNCED';

    for (const leg of paymentLegs) {
      if (leg.method === 'CASH' && leg.amountTendered !== undefined && leg.amountTendered < leg.amount) {
        throw new ServiceError(400, 'Cash tendered is less than cash payment amount');
      }
    }

    const saleInsert = await tx.query(
      `INSERT INTO sales (
        client_tx_id, receipt_number, terminal_id, cashier_id, shift_id,
        subtotal, discount_amount, discount_reason, discount_authorized_by,
        tax_rate, tax_amount, total_amount, status, sync_status, sync_notes,
        created_offline, sold_at, synced_at, payload_hash
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, NOW(), $18)
      RETURNING *`,
      [
        clientTxId,
        receiptNumber,
        input.terminalId,
        actor.id,
        activeShiftId,
        subtotal,
        discountAmount,
        input.discountReason ?? null,
        discountAuthorizerId,
        taxRate,
        taxAmount,
        totalAmount,
        saleStatus,
        syncStatus,
        syncNotes.length > 0 ? syncNotes.join('; ') : null,
        Boolean(input.createdOffline),
        input.soldAt ? new Date(input.soldAt) : new Date(),
        payloadHash,
      ]
    );

    const sale = saleInsert.rows[0];
    if (consumedDiscountJti) {
      await tx.query(
        `UPDATE discount_authorizations SET consumed_sale_id = $1 WHERE jti = $2`,
        [sale.id, consumedDiscountJti]
      );
    }
    const insertedItems = [];

    for (const item of resolvedItems) {
      const itemRes = await tx.query(
        `INSERT INTO sale_items (
          sale_id, product_id, product_name_snapshot, category_name_snapshot,
          flavour_id, flavour_name_snapshot, has_toppings, quantity, unit_price, line_total,
          recipe_version_id, recipe_cost_per_serving_snapshot
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        RETURNING *`,
        [
          sale.id,
          item.productId,
          item.productName,
          item.categoryName,
          item.flavourId,
          item.flavourName,
          item.hasToppings,
          item.quantity,
          item.unitPrice,
          item.lineTotal,
          item.recipeVersionId,
          item.recipeCostPerServing,
        ]
      );
      insertedItems.push(itemRes.rows[0]);
      await tx.query(
        `INSERT INTO product_stock_movements (
          product_id, flavour_id, movement_type, quantity_delta, balance_after, reference_type, reference_id, reason, actor_id
        ) VALUES ($1, $2, 'SALE', $3, $4, 'sale', $5, $6, $7)`,
        [
          item.productId,
          item.flavourId ?? null,
          item.stockDelta,
          item.stockBalanceAfter,
          sale.id,
          `Sale ${receiptNumber}`,
          actor.id,
        ]
      );
    }

    const insertedPayments = [];

    const paybillAccountRef = `KLF${receiptNumber.replace(/[^A-Z0-9]/gi, '').slice(-8).toUpperCase()}`;

    for (const leg of paymentLegs) {
      const isCash = leg.method === 'CASH';
      const isInHouse = leg.method === 'IN_HOUSE';
      const isImmediate = isCash || isInHouse;
      const amountTendered = isCash ? (leg.amountTendered ?? leg.amount) : null;
      const changeGiven =
        isCash && amountTendered !== null ? Number((amountTendered - leg.amount).toFixed(2)) : null;

      const isPaybill = leg.method === 'MPESA' && leg.mpesaMode === 'PAYBILL_MANUAL';
      const accountRef = isPaybill ? paybillAccountRef : null;
      const inHousePaidNow = isInHouse && leg.inHouseStatus === 'PAID';
      const inHouseStatusVal = isInHouse ? (inHousePaidNow ? 'PAID' : 'UNPAID') : null;
      const inHouseAmountPaidVal = inHousePaidNow ? leg.amount : 0;
      const inHouseMethodVal = inHousePaidNow ? (leg.inHousePaidMethod ?? 'CASH') : null;

      if (leg.clientPaymentId) {
        const dupPay = await tx.query('SELECT id FROM payments WHERE client_payment_id = $1', [
          leg.clientPaymentId,
        ]);
        if (dupPay.rows[0]) {
          throw new ServiceError(409, 'Duplicate payment portion submission rejected');
        }
      }

      const paymentStatus = isImmediate ? 'PAID' : 'PENDING';
      const verificationStatus = isImmediate ? 'CONFIRMED' : 'NOT_CONFIRMED';
      const offlineMpesaDesc =
        input.createdOffline && leg.method === 'MPESA'
          ? 'Recorded offline — awaiting manual verification'
          : null;
      const paymentRes = await tx.query(
        `INSERT INTO payments (
          sale_id, client_payment_id, method, amount, status, verification_status, transaction_reference,
          amount_tendered, change_given, mpesa_mode, account_reference, payer_phone,
          in_house_person, in_house_settled, in_house_status, in_house_amount_paid,
          in_house_settled_at, in_house_settled_method, in_house_settled_by,
          verified_by, verified_at, result_desc
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)
        RETURNING *`,
        [
          sale.id,
          leg.clientPaymentId ?? null,
          leg.method,
          leg.amount,
          paymentStatus,
          verificationStatus,
          leg.transactionReference ?? null,
          amountTendered,
          changeGiven,
          leg.method === 'MPESA' ? (leg.mpesaMode ?? 'PAYBILL_MANUAL') : null,
          accountRef,
          leg.mpesaPhone ?? null,
          isInHouse ? leg.inHousePerson!.trim() : null,
          inHousePaidNow,
          inHouseStatusVal,
          inHouseAmountPaidVal,
          inHousePaidNow ? new Date() : null,
          inHouseMethodVal,
          inHousePaidNow ? actor.id : null,
          isImmediate ? actor.id : null,
          isImmediate ? new Date() : null,
          offlineMpesaDesc,
        ]
      );
      const insertedPay = paymentRes.rows[0];
      insertedPayments.push(insertedPay);

      if (inHousePaidNow) {
        await tx.query(
          `INSERT INTO in_house_settlements (
            payment_id, sale_id, amount, settled_method, transaction_reference, received_by
          ) VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            insertedPay.id,
            sale.id,
            leg.amount,
            inHouseMethodVal,
            leg.transactionReference ?? null,
            actor.id,
          ]
        );
      }
    }

    const insertedAllocations = [];
    if (input.splitAllocations && input.splitAllocations.length > 0) {
      for (let i = 0; i < input.splitAllocations.length; i++) {
        const alloc = input.splitAllocations[i];
        const linkedPay =
          alloc.paymentLegIndex !== undefined
            ? insertedPayments[alloc.paymentLegIndex]
            : insertedPayments[i] ?? null;
        const isAllocPaid = linkedPay?.status === 'PAID';
        const allocRes = await tx.query(
          `INSERT INTO sale_split_allocations (
            sale_id, client_allocation_id, split_mode, customer_label,
            allocated_amount, paid_amount, status, assigned_items, payment_id
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
          RETURNING *`,
          [
            sale.id,
            alloc.clientAllocationId ?? null,
            alloc.splitMode,
            alloc.customerLabel.trim(),
            alloc.allocatedAmount,
            isAllocPaid ? alloc.allocatedAmount : 0,
            isAllocPaid ? 'PAID' : 'PENDING',
            JSON.stringify(alloc.assignedItems ?? []),
            linkedPay?.id ?? null,
          ]
        );
        insertedAllocations.push(allocRes.rows[0]);
      }
    }

    // Deduct recipe ingredients only when sale is COMPLETED
    if (saleStatus === 'COMPLETED') {
      await deductRecipeIngredientsForSale(sale.id, actor.id, input.terminalId, tx);
    }

    if (input.openOrderId) {
      await tx.query(
        `UPDATE open_orders SET
          status = 'COMPLETED',
          completed_sale_id = $1,
          version = version + 1,
          updated_at = NOW()
         WHERE id = $2`,
        [sale.id, input.openOrderId]
      );
    }

    for (const disc of pendingDiscrepancies) {
      await tx.query(
        `INSERT INTO stock_discrepancies (
          sale_id, client_tx_id, product_id, flavour_id, device_id, terminal_id,
          expected_available, sold_quantity, shortage_amount, status
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'OPEN')`,
        [
          sale.id,
          clientTxId,
          disc.productId,
          disc.flavourId,
          input.deviceId ?? null,
          input.terminalId,
          disc.expectedAvailable,
          disc.soldQuantity,
          disc.shortageAmount,
        ]
      );
    }

    if (isHybridLocal && !input.createdOffline) {
      const outboxPayload = {
        clientTxId,
        receiptNumber,
        terminalId: input.terminalId,
        items: input.items,
        discountAmount,
        discountReason: input.discountReason ?? undefined,
        discountAuthorizedBy: input.discountAuthorizedBy ?? null,
        discountAuthToken: input.discountAuthToken ?? undefined,
        cashierId: actor.id,
        payments: paymentLegs,
        splitAllocations: input.splitAllocations ?? undefined,
        soldAt: sale.sold_at || new Date().toISOString(),
      };
      await tx.query(
        `INSERT INTO sync_outbox (entity_type, client_tx_id, payload_json, payload_hash, status)
         VALUES ('SALE', $1, $2::jsonb, $3, 'PENDING')
         ON CONFLICT (client_tx_id) DO NOTHING`,
        [clientTxId, JSON.stringify(outboxPayload), payloadHash]
      );
    }

    await recordAudit(
      {
        actorId: actor.id,
        action: input.createdOffline ? 'OFFLINE_SALE_SYNCED' : 'SALE_CREATED',
        entityType: 'sale',
        entityId: sale.id,
        details: {
          receipt_number: receiptNumber,
          total_amount: totalAmount,
          payments: paymentLegs.map((p) => ({ method: p.method, amount: p.amount, mpesaMode: p.mpesaMode })),
          sale_status: saleStatus,
          sync_status: syncStatus,
        },
        terminalId: input.terminalId,
      },
      tx
    );

    return {
      sale,
      items: insertedItems,
      payments: insertedPayments,
      splitAllocations: insertedAllocations,
      deduplicated: false,
    };
  });

  return result;
}
