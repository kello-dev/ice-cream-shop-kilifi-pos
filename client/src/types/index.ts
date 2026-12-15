export type UserRole = 'ADMIN' | 'MANAGER' | 'CASHIER';

export interface User {
  id: string;
  username: string;
  full_name: string;
  email: string | null;
  email_verified?: boolean;
  role: UserRole;
  is_active: boolean;
  can_manage_products: boolean;
  can_manage_inventory: boolean;
  can_authorize_discounts: boolean;
  can_manage_recipes: boolean;
  can_manage_suppliers_purchases: boolean;
  can_manage_shifts: boolean;
}

export interface Category {
  id: string;
  name: string;
  description: string | null;
  has_toppings_option: boolean;
  requires_flavour: boolean;
  sort_order: number;
  is_active: boolean;
}

export interface Flavour {
  id: string;
  name: string;
  stock_units: number;
  low_stock_threshold: number;
  is_active: boolean;
}

export interface Product {
  id: string;
  category_id: string;
  category_name: string;
  flavour_id: string | null;
  flavour_name: string | null;
  name: string;
  description?: string | null;
  image_url?: string | null;
  base_price: number;
  toppings_price: number | null;
  plain_enabled?: boolean;
  toppings_enabled?: boolean;
  has_toppings_option: boolean;
  requires_flavour: boolean;
  has_recipe?: boolean;
  recipe_cost_per_serving?: number | null;
  stock_units: number;
  low_stock_threshold: number;
  purchase_unit?: string;
  consumption_unit?: string;
  scoops_per_packet?: number;
  last_purchase_cost?: number;
  in_stock?: boolean;
  is_active: boolean;
}

export interface OpenOrder {
  id: string;
  order_reference: string;
  customer_label: string | null;
  terminal_id: string;
  cashier_id: string;
  cashier_name?: string;
  status: 'OPEN' | 'HELD' | 'COMPLETED' | 'CANCELLED';
  items: CartItem[];
  subtotal: number;
  discount_amount: number;
  discount_reason?: string | null;
  discount_authorized_by?: string | null;
  total_amount: number;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface ShopSettings {
  shop_info: {
    name: string;
    tagline: string;
    currency: string;
    address?: string;
    phone?: string;
  };
  tax_config: {
    rate: number;
    inclusive: boolean;
    label: string;
  };
}

export interface CartItem {
  key: string;
  productId: string;
  productName: string;
  categoryName: string;
  flavourId: string | null;
  flavourName: string | null;
  hasToppings: boolean;
  quantity: number;
  unitPrice: number;
}

export interface PendingOfflinePaymentLeg {
  clientPaymentId: string;
  method: 'CASH' | 'MPESA' | 'IN_HOUSE';
  amount: number;
  amountTendered?: number;
  transactionReference?: string;
  mpesaPhone?: string;
  mpesaMode?: 'PAYBILL_MANUAL' | 'SEND_MONEY';
  inHousePerson?: string;
  inHouseStatus?: 'PAID' | 'UNPAID';
  inHousePaidMethod?: 'CASH' | 'MPESA';
}

export interface SplitAllocationInput {
  clientAllocationId: string;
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

export interface PendingOfflineSale {
  clientTxId: string;
  receiptNumber: string;
  terminalId: string;
  cashierId: string;
  cashierName: string;
  items: Array<{
    productId: string;
    productName: string;
    categoryName: string;
    flavourId: string | null;
    flavourName: string | null;
    hasToppings: boolean;
    quantity: number;
    unitPrice: number;
    lineTotal: number;
  }>;
  subtotal: number;
  discountAmount: number;
  discountReason?: string;
  discountAuthorizedBy?: string | null;
  discountAuthToken?: string | null;
  creatorAuthToken?: string | null;
  taxRate: number;
  taxAmount: number;
  totalAmount: number;
  paymentMethod: 'CASH' | 'MPESA' | 'IN_HOUSE' | 'SPLIT';
  payments?: PendingOfflinePaymentLeg[];
  splitAllocations?: SplitAllocationInput[];
  amountTendered: number;
  changeGiven: number;
  soldAt: string;
  syncStatus: 'PENDING' | 'CONFLICT' | 'ERROR' | 'NEEDS_DISCOUNT_APPROVAL' | 'REAUTH_REQUIRED';
  retryCount?: number;
  nextRetryAt?: string;
  lastError?: string;
}

export interface PendingOfflinePurchase {
  clientPurchaseId: string;
  productId: string;
  productName: string;
  categoryName: string;
  supplierId: string | null;
  supplierName: string;
  packetsPurchased: number;
  scoopsPerPacket: number;
  purchaseUnit: string;
  subtotal: number;
  vatTreatment: 'EXCLUSIVE' | 'INCLUSIVE' | 'EXEMPT';
  vatRate: number;
  vatAmount: number;
  totalCost: number;
  purchaseDate: string;
  notes?: string;
  actorName: string;
  createdAt: string;
  syncStatus: 'PENDING' | 'ERROR';
  retryCount?: number;
  nextRetryAt?: string;
  lastError?: string;
}

export interface PendingOfflineExpenditure {
  clientExpenseId: string;
  purchasedByName: string;
  description: string;
  category: string;
  quantity: number;
  unitOfMeasure: string;
  unitCost: number;
  totalCost: number;
  receiptReference?: string;
  notes?: string;
  submittedAt: string;
  submittedByName: string;
  syncStatus: 'PENDING' | 'ERROR';
  retryCount?: number;
  nextRetryAt?: string;
  lastError?: string;
}

export interface ReceiptData {
  receiptNumber: string;
  soldAt: string;
  terminalId: string;
  cashierName: string;
  items: Array<{
    productName: string;
    categoryName?: string | null;
    flavourName?: string | null;
    hasToppings?: boolean;
    quantity: number;
    unitPrice: number;
    lineTotal: number;
  }>;
  subtotal: number;
  discountAmount: number;
  taxRate: number;
  taxAmount: number;
  totalAmount: number;
  paymentMethod: 'CASH' | 'MPESA' | 'IN_HOUSE' | string;
  paymentStatus: 'PAID' | 'PENDING' | 'FAILED' | 'CANCELLED' | 'TIMED_OUT' | 'REFUNDED';
  inHousePerson?: string | null;
  payments?: Array<{
    method: string;
    amount: number;
    status: string;
    transaction_reference?: string | null;
  }>;
  transactionReference?: string | null;
  amountTendered?: number | null;
  changeGiven?: number | null;
  createdOffline?: boolean;
}
