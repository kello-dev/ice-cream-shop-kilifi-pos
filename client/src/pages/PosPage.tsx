import { useEffect, useMemo, useState } from 'react';
import { v4 as uuidv4 } from 'uuid';
import {
  Banknote,
  CheckCircle2,
  ClipboardList,
  Home,
  IceCream,
  Minus,
  PauseCircle,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  ShoppingCart,
  Smartphone,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { apiRequest, getAuthToken, getTerminalId } from '../api/client';
import { useAuth } from '../context/AuthContext';
import {
  hasPendingAppUpdate,
  isPosTransactionBusy,
  setActiveCartItemCount,
  setActiveTransactionBusy,
} from '../utils/desktopUpdater';
import { checkForNewVersionAndReloadIfSafe } from '../utils/versionCheck';
import {
  formatSellingOptionButtonLabel,
  getSellingOptionLabel,
  isMilkshakeCategory,
} from '../utils/sellingOptions';
import { useSync } from '../context/SyncContext';
import {
  enqueueOfflineSale,
  getLocalOpenOrders,
  removeLocalOpenOrder,
  replaceLocalOpenOrders,
  saveLocalOpenOrder,
} from '../db/indexedDb';
import {
  CartItem,
  OpenOrder,
  PendingOfflinePaymentLeg,
  Product,
  ReceiptData,
  SplitAllocationInput,
} from '../types';
import { ReceiptModal } from '../components/ReceiptModal';
import { PasswordInput } from '../components/PasswordInput';

function ProductThumbnail({ src, alt }: { src?: string | null; alt: string }) {
  const [hasError, setHasError] = useState(false);

  useEffect(() => {
    setHasError(false);
  }, [src]);

  if (!src || hasError) {
    return (
      <div className="mb-3 flex aspect-[4/3] w-full items-center justify-center rounded-xl border border-kilifi-cream-border/60 bg-kilifi-cream/60 text-kilifi-pink/60">
        <IceCream className="h-9 w-9" aria-hidden="true" />
      </div>
    );
  }

  return (
    <div className="mb-3 aspect-[4/3] w-full overflow-hidden rounded-xl border border-kilifi-cream-border/60 bg-kilifi-cream/40">
      <img
        src={src}
        alt={alt}
        loading="lazy"
        decoding="async"
        onError={() => setHasError(true)}
        className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-105"
      />
    </div>
  );
}

export function PosPage() {
  const { user } = useAuth();
  const { isOnline, categories, products, settings, refreshPending, refreshCatalog } = useSync();

  const activeCategories = useMemo(
    () => categories.filter((c) => c.is_active),
    [categories]
  );

  // Requirement 2: No "All Menu" option; default to first category
  const [selectedCategoryId, setSelectedCategoryId] = useState<string>('');
  useEffect(() => {
    if (!selectedCategoryId && activeCategories.length > 0) {
      setSelectedCategoryId(activeCategories[0].id);
    }
  }, [activeCategories, selectedCategoryId]);

  const [search, setSearch] = useState('');
  const [cart, setCart] = useState<CartItem[]>([]);

  // Requirement 4: Multiple Open Orders / Order Queue
  const [openOrders, setOpenOrders] = useState<OpenOrder[]>([]);
  const [showOrderQueue, setShowOrderQueue] = useState(false);
  const [activeOrderId, setActiveOrderId] = useState<string | null>(null);
  const [activeOrderVersion, setActiveOrderVersion] = useState<number | undefined>(undefined);
  const [activeOrderRef, setActiveOrderRef] = useState<string | null>(null);
  const [customerLabel, setCustomerLabel] = useState('');
  const [orderSaving, setOrderSaving] = useState(false);
  const [cancelTargetOrder, setCancelTargetOrder] = useState<OpenOrder | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelError, setCancelError] = useState('');
  const [cancellingOrder, setCancellingOrder] = useState(false);

  // Discount state (Admin or authorized Manager only)
  const [draftClientTxId, setDraftClientTxId] = useState<string>(() => uuidv4());
  const [draftOrderId, setDraftOrderId] = useState<string>(() => uuidv4());
  const [discountAmount, setDiscountAmount] = useState<number>(0);
  const [discountReason, setDiscountReason] = useState<string>('');
  const [discountAuthorizedBy, setDiscountAuthorizedBy] = useState<string | null>(null);
  const [discountAuthToken, setDiscountAuthToken] = useState<string | null>(null);
  const [showDiscountModal, setShowDiscountModal] = useState(false);
  const [authUsername, setAuthUsername] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [authError, setAuthError] = useState('');
  const [pendingDiscountVal, setPendingDiscountVal] = useState('');
  const [pendingDiscountReason, setPendingDiscountReason] = useState('');

  // Payment state
  const [paymentMethod, setPaymentMethod] = useState<
    'CASH' | 'MPESA' | 'IN_HOUSE' | 'SPLIT'
  >('CASH');
  const [pendingMpesaSale, setPendingMpesaSale] = useState<{
    saleId: string;
    receiptNumber: string;
    accountReference?: string | null;
    mode?: string;
    status: string;
    resultDesc?: string | null;
    mpesaReceipt?: string | null;
  } | null>(null);
  const [amountTendered, setAmountTendered] = useState<string>('');
  const [mpesaAmountReceived, setMpesaAmountReceived] = useState<string>('');
  const [mpesaRef, setMpesaRef] = useState<string>('');
  const [inHousePerson, setInHousePerson] = useState<string>('');
  const [inHouseStatus, setInHouseStatus] = useState<'UNPAID' | 'PAID'>('UNPAID');
  const [inHousePaidMethod, setInHousePaidMethod] = useState<'CASH' | 'MPESA'>('CASH');
  const [inHouseRef, setInHouseRef] = useState<string>('');
  const [splitCash, setSplitCash] = useState<string>('');
  const [splitMpesa, setSplitMpesa] = useState<string>('');
  const [splitInHouse, setSplitInHouse] = useState<string>('');
  const [splitType, setSplitType] = useState<'METHODS' | 'CUSTOMERS'>('METHODS');
  const [customerSplitMode, setCustomerSplitMode] = useState<'EQUAL' | 'CUSTOM' | 'ITEM_BASED'>('EQUAL');
  const [customerCount, setCustomerCount] = useState<number>(2);
  const [customerShares, setCustomerShares] = useState<
    Array<{
      label: string;
      amount: string;
      method: 'CASH' | 'MPESA' | 'IN_HOUSE';
      phone: string;
      inHousePerson: string;
      itemKeys: string[];
    }>
  >([
    { label: 'Customer 1', amount: '', method: 'CASH', phone: '', inHousePerson: '', itemKeys: [] },
    { label: 'Customer 2', amount: '', method: 'MPESA', phone: '', inHousePerson: '', itemKeys: [] },
  ]);
  const [processing, setProcessing] = useState(false);
  const [checkoutError, setCheckoutError] = useState('');
  const [receipt, setReceipt] = useState<ReceiptData | null>(null);

  // Persist active cart across offline close/reopen
  const cartStorageKey = `kilifi_active_cart_${user?.id || 'pos'}`;
  useEffect(() => {
    try {
      const saved = localStorage.getItem(cartStorageKey);
      if (saved && cart.length === 0) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) setCart(parsed);
      }
    } catch {
      // ignore
    }
  }, [cartStorageKey]);

  useEffect(() => {
    try {
      if (cart.length > 0) {
        localStorage.setItem(cartStorageKey, JSON.stringify(cart));
      } else {
        localStorage.removeItem(cartStorageKey);
      }
    } catch {
      // ignore
    }
  }, [cart, cartStorageKey]);

  const loadOpenOrders = async () => {
    if (!navigator.onLine) {
      const local = await getLocalOpenOrders();
      setOpenOrders(local);
      return;
    }
    try {
      const res = await apiRequest<{ orders: OpenOrder[] }>('/orders');
      await replaceLocalOpenOrders(res.orders);
      const merged = await getLocalOpenOrders();
      setOpenOrders(merged.length > 0 ? merged : res.orders);
    } catch {
      const local = await getLocalOpenOrders();
      setOpenOrders(local);
    }
  };

  useEffect(() => {
    loadOpenOrders();
  }, [isOnline]);

  const refreshMpesaStatus = async (saleId: string) => {
    try {
      const res = await apiRequest<{
        saleId: string;
        receiptNumber: string;
        saleStatus: string;
        payments: Array<{
          method: string;
          status: string;
          mpesa_mode?: string;
          account_reference?: string | null;
          mpesa_receipt_number?: string | null;
          result_desc?: string | null;
        }>;
      }>(`/sales/${saleId}/payment-status`);
      const mpesaLeg = res.payments.find((p) => p.method === 'MPESA');
      if (mpesaLeg) {
        setPendingMpesaSale((prev) =>
          prev
            ? {
                ...prev,
                status: mpesaLeg.status,
                accountReference: mpesaLeg.account_reference,
                resultDesc: mpesaLeg.result_desc,
                mpesaReceipt: mpesaLeg.mpesa_receipt_number,
              }
            : null
        );
      }
    } catch {
      // ignore transient poll errors
    }
  };

  useEffect(() => {
    if (!pendingMpesaSale || pendingMpesaSale.status !== 'PENDING' || !isOnline) return;
    const timer = setInterval(() => {
      refreshMpesaStatus(pendingMpesaSale.saleId);
    }, 3500);
    return () => clearInterval(timer);
  }, [pendingMpesaSale, isOnline]);

  const filteredProducts = useMemo(() => {
    return products.filter((p) => {
      if (!p.is_active) return false;
      if (selectedCategoryId && p.category_id !== selectedCategoryId) return false;
      if (search.trim()) {
        const q = search.toLowerCase();
        return (
          p.name.toLowerCase().includes(q) ||
          p.category_name.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [products, selectedCategoryId, search]);

  useEffect(() => {
    if (!isOnline) return;
    let lastFocusRefreshAt = 0;
    const onFocus = () => {
      const now = Date.now();
      if (document.visibilityState === 'visible' && now - lastFocusRefreshAt >= 120_000) {
        lastFocusRefreshAt = now;
        refreshCatalog();
      }
    };
    window.addEventListener('focus', onFocus);
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        lastFocusRefreshAt = Date.now();
        refreshCatalog();
      }
    }, 300_000);
    return () => {
      window.removeEventListener('focus', onFocus);
      window.clearInterval(interval);
    };
  }, [isOnline, refreshCatalog]);

  useEffect(() => {
    setActiveCartItemCount(cart.length);
  }, [cart.length]);

  useEffect(() => {
    const busy = Boolean(processing || pendingMpesaSale?.status === 'PENDING');
    setActiveTransactionBusy(busy);
    if (!busy && cart.length === 0 && hasPendingAppUpdate() && !isPosTransactionBusy()) {
      void checkForNewVersionAndReloadIfSafe(true);
    }
    return () => {
      setActiveTransactionBusy(false);
    };
  }, [cart.length, processing, pendingMpesaSale?.status]);

  const addToCart = (product: Product, hasToppings: boolean) => {
    const available = Number(product.stock_units ?? 0);
    if (available <= 0) return;
    const flavourId = product.flavour_id ?? null;
    const flavourName = product.flavour_name ?? null;
    const unitPrice =
      hasToppings && product.toppings_price !== null
        ? product.toppings_price
        : product.base_price;
    const key = `${product.id}_${flavourId || 'none'}_${hasToppings ? 'top' : 'plain'}`;

    setCart((prev) => {
      const totalForProduct = prev
        .filter((i) => i.productId === product.id)
        .reduce((s, i) => s + i.quantity, 0);
      if (totalForProduct + 1 > available) {
        setCheckoutError(`Only ${available} remaining for ${product.name}.`);
        return prev;
      }
      setCheckoutError('');
      const existing = prev.find((i) => i.key === key);
      if (existing) {
        return prev.map((i) => (i.key === key ? { ...i, quantity: i.quantity + 1 } : i));
      }
      return [
        ...prev,
        {
          key,
          productId: product.id,
          productName: product.name,
          categoryName: product.category_name,
          flavourId,
          flavourName,
          hasToppings,
          quantity: 1,
          unitPrice,
        },
      ];
    });
  };

  const handleProductClick = (product: Product, hasToppings: boolean) => {
    const isInStock = Number(product.stock_units ?? 0) > 0;
    if (!isInStock) return;
    addToCart(product, hasToppings);
  };

  const updateQty = (key: string, delta: number) => {
    setCart((prev) => {
      const target = prev.find((i) => i.key === key);
      if (!target) return prev;
      if (delta > 0) {
        const prod = products.find((p) => p.id === target.productId);
        const available = Number(prod?.stock_units ?? 0);
        const totalForProduct = prev
          .filter((i) => i.productId === target.productId)
          .reduce((s, i) => s + i.quantity, 0);
        if (totalForProduct + delta > available) {
          setCheckoutError(`Only ${available} remaining for ${target.productName}.`);
          return prev;
        }
      }
      setCheckoutError('');
      return prev
        .map((i) => (i.key === key ? { ...i, quantity: i.quantity + delta } : i))
        .filter((i) => i.quantity > 0);
    });
  };

  const resetActiveCart = () => {
    setCart([]);
    setDraftClientTxId(uuidv4());
    setDraftOrderId(uuidv4());
    setDiscountAmount(0);
    setDiscountReason('');
    setDiscountAuthorizedBy(null);
    setDiscountAuthToken(null);
    setActiveOrderId(null);
    setActiveOrderVersion(undefined);
    setActiveOrderRef(null);
    setCustomerLabel('');
    setAmountTendered('');
    setMpesaAmountReceived('');
    setMpesaRef('');
    setInHousePerson('');
    setInHouseStatus('UNPAID');
    setInHousePaidMethod('CASH');
    setInHouseRef('');
    setSplitCash('');
    setSplitMpesa('');
    setSplitInHouse('');
    setSplitType('METHODS');
    setCustomerShares([
      { label: 'Customer 1', amount: '', method: 'CASH', phone: '', inHousePerson: '', itemKeys: [] },
      { label: 'Customer 2', amount: '', method: 'MPESA', phone: '', inHousePerson: '', itemKeys: [] },
    ]);
    setCheckoutError('');
  };

  const handleHoldOrder = async () => {
    if (cart.length === 0) return;
    setOrderSaving(true);
    setCheckoutError('');
    try {
      if (!navigator.onLine) {
        const nowIso = new Date().toISOString();
        const localId = activeOrderId || `local-${uuidv4()}`;
        const localOrd: OpenOrder = {
          id: localId,
          order_reference: activeOrderRef || `HOLD-${Date.now().toString(36).toUpperCase().slice(-5)}`,
          customer_label: customerLabel || null,
          terminal_id: getTerminalId(),
          cashier_id: user?.id || '',
          cashier_name: user?.full_name,
          status: 'HELD',
          items: cart,
          subtotal,
          discount_amount: discountAmount,
          discount_reason: discountReason || null,
          discount_authorized_by: discountAuthorizedBy,
          total_amount: totalAmount,
          version: (activeOrderVersion || 0) + 1,
          created_at: nowIso,
          updated_at: nowIso,
        };
        await saveLocalOpenOrder(localOrd);
        resetActiveCart();
        await loadOpenOrders();
        setShowOrderQueue(true);
        return;
      }

      if (activeOrderId && !activeOrderId.startsWith('local-')) {
        await apiRequest(`/orders/${activeOrderId}`, {
          method: 'PATCH',
          body: JSON.stringify({
            customerLabel: customerLabel || null,
            status: 'HELD',
            items: cart,
            discountAmount,
            discountReason: discountReason || null,
            discountAuthorizedBy,
            ...(discountAuthToken ? { discountAuthToken } : {}),
            expectedVersion: activeOrderVersion,
          }),
        });
      } else {
        if (activeOrderId?.startsWith('local-')) {
          await removeLocalOpenOrder(activeOrderId);
        }
        await apiRequest('/orders', {
          method: 'POST',
          body: JSON.stringify({
            id: draftOrderId,
            customerLabel: customerLabel || undefined,
            terminalId: getTerminalId(),
            status: 'HELD',
            items: cart,
            discountAmount,
            discountReason: discountReason || undefined,
            discountAuthorizedBy,
            ...(discountAuthToken ? { discountAuthToken } : {}),
            ...(discountAuthToken ? { discountAuthToken } : {}),
          }),
        });
      }
      resetActiveCart();
      await loadOpenOrders();
      setShowOrderQueue(true);
    } catch (err: any) {
      setCheckoutError(err?.message || 'Failed to hold order');
    } finally {
      setOrderSaving(false);
    }
  };

  const handleResumeOrder = (ord: OpenOrder) => {
    setCart(ord.items);
    setDraftClientTxId(uuidv4());
    setDiscountAmount(ord.discount_amount || 0);
    setDiscountReason(ord.discount_reason || '');
    setDiscountAuthorizedBy(ord.discount_authorized_by || null);
    setDiscountAuthToken(null);
    setActiveOrderId(ord.id);
    setActiveOrderVersion(ord.version);
    setActiveOrderRef(ord.order_reference);
    setCustomerLabel(ord.customer_label || '');
    setShowOrderQueue(false);
    setCheckoutError('');
  };

  const handleCancelOpenOrder = (ord: OpenOrder) => {
    setCancelError('');
    setCancelReason('');
    setCancelTargetOrder(ord);
  };

  const handleConfirmCancelOrder = async () => {
    if (!cancelTargetOrder || cancellingOrder) return;
    const trimmedReason = cancelReason.trim();
    if (trimmedReason.length < 3) {
      setCancelError('Please enter a cancellation reason (at least 3 characters).');
      return;
    }
    if (!cancelTargetOrder.id.startsWith('local-') && !navigator.onLine) {
      setCancelError('Server open orders can only be cancelled while online.');
      return;
    }
    setCancellingOrder(true);
    setCancelError('');
    try {
      if (cancelTargetOrder.id.startsWith('local-')) {
        await removeLocalOpenOrder(cancelTargetOrder.id);
      } else {
        await apiRequest(`/orders/${cancelTargetOrder.id}/cancel`, {
          method: 'POST',
          body: JSON.stringify({ reason: trimmedReason }),
        });
      }
      if (activeOrderId === cancelTargetOrder.id) resetActiveCart();
      setCancelTargetOrder(null);
      setCancelReason('');
      await loadOpenOrders();
    } catch (err: any) {
      setCancelError(err?.message || 'Unable to cancel order');
    } finally {
      setCancellingOrder(false);
    }
  };

  const subtotal = useMemo(
    () => cart.reduce((sum, i) => sum + i.unitPrice * i.quantity, 0),
    [cart]
  );

  const netAfterDiscount = Math.max(0, subtotal - discountAmount);
  const taxRate = settings.tax_config?.rate || 0;
  const taxAmount =
    taxRate > 0
      ? settings.tax_config.inclusive
        ? Number((netAfterDiscount - netAfterDiscount / (1 + taxRate / 100)).toFixed(2))
        : Number(((netAfterDiscount * taxRate) / 100).toFixed(2))
      : 0;
  const totalAmount = settings.tax_config?.inclusive
    ? netAfterDiscount
    : Number((netAfterDiscount + taxAmount).toFixed(2));

  const parsedTendered = amountTendered ? Number(amountTendered) : totalAmount;
  const changeDue = paymentMethod === 'CASH' ? Math.max(0, parsedTendered - totalAmount) : 0;
  const parsedMpesaReceived =
    mpesaAmountReceived === '' ? totalAmount : Number(mpesaAmountReceived);
  const mpesaRemaining =
    paymentMethod === 'MPESA'
      ? Math.max(0, Number((totalAmount - parsedMpesaReceived).toFixed(2)))
      : 0;
  const mpesaOverpayment =
    paymentMethod === 'MPESA'
      ? Math.max(0, Number((parsedMpesaReceived - totalAmount).toFixed(2)))
      : 0;

  const canDirectlyDiscount =
    user?.role === 'ADMIN' || Boolean(user?.can_authorize_discounts);

  const handleOpenDiscountModal = () => {
    setAuthError('');
    setPendingDiscountVal(discountAmount ? String(discountAmount) : '');
    setPendingDiscountReason(discountReason);
    setAuthUsername('');
    setAuthPassword('');
    setShowDiscountModal(true);
  };

  const handleApplyDiscount = async () => {
    setAuthError('');
    const val = Number(pendingDiscountVal || 0);
    if (isNaN(val) || val < 0 || val > subtotal) {
      setAuthError('Discount must be between 0 and subtotal.');
      return;
    }

    if (val === 0) {
      setDiscountAmount(0);
      setDiscountReason('');
      setDiscountAuthorizedBy(null);
      setShowDiscountModal(false);
      return;
    }

    if (canDirectlyDiscount) {
      setDiscountAmount(val);
      setDiscountReason(pendingDiscountReason || 'Authorized discount');
      setDiscountAuthorizedBy(user!.id);
      setShowDiscountModal(false);
      return;
    }

    if (!isOnline) {
      setAuthError('Online connection required to verify Admin/Manager discount authorization.');
      return;
    }

    try {
      const isExistingServerOrder = Boolean(activeOrderId && !activeOrderId.startsWith('local-'));
      const res = await apiRequest<{
        authorizedBy: { id: string };
        discountAuthToken: string;
      }>('/auth/authorize-discount', {
        method: 'POST',
        body: JSON.stringify({
          username: authUsername,
          password: authPassword,
          targetType: isExistingServerOrder ? 'ORDER' : 'SALE',
          ...(isExistingServerOrder ? { orderId: activeOrderId } : { clientTxId: draftClientTxId }),
          maxDiscountAmount: val,
        }),
      });
      setDiscountAmount(val);
      setDiscountReason(pendingDiscountReason || 'Manager/Admin authorized discount');
      setDiscountAuthorizedBy(res.authorizedBy.id);
      setDiscountAuthToken(res.discountAuthToken);
      setShowDiscountModal(false);
    } catch (err: any) {
      setAuthError(err?.message || 'Authorization failed');
    }
  };

  // Compute equal split amounts with cent rounding on Customer 1
  const computeEqualShares = (count: number, total: number) => {
    const base = Math.floor((total / count) * 100) / 100;
    const rem = Number((total - base * count).toFixed(2));
    return Array.from({ length: count }, (_, idx) =>
      Number((idx === 0 ? base + rem : base).toFixed(2))
    );
  };

  const handleCheckout = async () => {
    if (cart.length === 0) return;
    setCheckoutError('');

    if (paymentMethod === 'CASH' && parsedTendered < totalAmount) {
      setCheckoutError('Cash tendered cannot be less than total amount.');
      return;
    }
    if (paymentMethod === 'MPESA') {
      if (Number.isNaN(parsedMpesaReceived) || parsedMpesaReceived <= 0) {
        setCheckoutError('Please enter a valid M-PESA amount received.');
        return;
      }
      if (parsedMpesaReceived < totalAmount - 0.01) {
        setCheckoutError(
          `M-PESA amount received is short by KSh ${mpesaRemaining.toLocaleString()}. Use SPLIT for partial payments.`
        );
        return;
      }
      if (parsedMpesaReceived > totalAmount + 0.01) {
        setCheckoutError('M-PESA amount received cannot exceed total amount.');
        return;
      }
    }
    if (paymentMethod === 'IN_HOUSE' && !inHousePerson.trim()) {
      setCheckoutError('Please enter the name of the person responsible for IN-HOUSE consumption.');
      return;
    }

    let builtSplitLegs: PendingOfflinePaymentLeg[] | undefined;
    let builtSplitAllocations: SplitAllocationInput[] | undefined;

    if (paymentMethod === 'SPLIT') {
      if (splitType === 'METHODS') {
        const legs: PendingOfflinePaymentLeg[] = [];
        if (Number(splitCash) > 0) {
          legs.push({
            clientPaymentId: uuidv4(),
            method: 'CASH',
            amount: Number(splitCash),
            amountTendered: Number(splitCash),
          });
        }
        if (Number(splitMpesa) > 0) {
          legs.push({
            clientPaymentId: uuidv4(),
            method: 'MPESA',
            amount: Number(splitMpesa),
            mpesaMode: 'PAYBILL_MANUAL',
            transactionReference: mpesaRef.trim() || undefined,
          });
        }
        if (Number(splitInHouse) > 0) {
          if (!inHousePerson.trim()) {
            setCheckoutError('Please enter the responsible person for the In-House split portion.');
            return;
          }
          legs.push({
            clientPaymentId: uuidv4(),
            method: 'IN_HOUSE',
            amount: Number(splitInHouse),
            inHousePerson: inHousePerson.trim(),
            inHouseStatus,
            inHousePaidMethod: inHouseStatus === 'PAID' ? inHousePaidMethod : undefined,
          });
        }
        const sum = Number(legs.reduce((s, l) => s + l.amount, 0).toFixed(2));
        if (legs.length < 1 || Math.abs(sum - totalAmount) > 0.01) {
          setCheckoutError(
            `Split payment total (KSh ${sum.toLocaleString()}) must equal KSh ${totalAmount.toLocaleString()}.`
          );
          return;
        }
        builtSplitLegs = legs;
      } else {
        // Multi-Customer Split (Equal, Custom, Item-Based)
        const equalAmounts = computeEqualShares(customerShares.length, totalAmount);
        const legs: PendingOfflinePaymentLeg[] = [];
        const allocs: SplitAllocationInput[] = [];

        for (let i = 0; i < customerShares.length; i++) {
          const share = customerShares[i];
          const shareAmount =
            customerSplitMode === 'EQUAL'
              ? equalAmounts[i]
              : customerSplitMode === 'ITEM_BASED'
              ? Number(
                  cart
                    .filter((item) => share.itemKeys.includes(item.key))
                    .reduce((s, item) => s + item.unitPrice * item.quantity, 0)
                    .toFixed(2)
                )
              : Number(Number(share.amount || 0).toFixed(2));

          if (shareAmount <= 0) {
            setCheckoutError(`${share.label || `Customer ${i + 1}`} must have an amount greater than 0.`);
            return;
          }
          if (share.method === 'IN_HOUSE' && !share.inHousePerson.trim()) {
            setCheckoutError(`Enter responsible person for ${share.label || `Customer ${i + 1}`}.`);
            return;
          }

          legs.push({
            clientPaymentId: uuidv4(),
            method: share.method,
            amount: shareAmount,
            amountTendered: share.method === 'CASH' ? shareAmount : undefined,
            mpesaMode: share.method === 'MPESA' ? 'PAYBILL_MANUAL' : undefined,
            inHousePerson: share.method === 'IN_HOUSE' ? share.inHousePerson.trim() : undefined,
            inHouseStatus: share.method === 'IN_HOUSE' ? 'UNPAID' : undefined,
          });

          allocs.push({
            clientAllocationId: uuidv4(),
            splitMode: customerSplitMode,
            customerLabel: share.label.trim() || `Customer ${i + 1}`,
            allocatedAmount: shareAmount,
            assignedItems:
              customerSplitMode === 'ITEM_BASED'
                ? cart
                    .filter((item) => share.itemKeys.includes(item.key))
                    .map((item) => ({
                      productId: item.productId,
                      productName: item.productName,
                      flavourId: item.flavourId,
                      quantity: item.quantity,
                      unitPrice: item.unitPrice,
                      lineTotal: Number((item.unitPrice * item.quantity).toFixed(2)),
                    }))
                : undefined,
            paymentLegIndex: i,
          });
        }

        const sum = Number(allocs.reduce((s, a) => s + a.allocatedAmount, 0).toFixed(2));
        if (Math.abs(sum - totalAmount) > 0.01) {
          setCheckoutError(
            `Customer split total (KSh ${sum.toLocaleString()}) must equal bill total (KSh ${totalAmount.toLocaleString()}).`
          );
          return;
        }
        builtSplitLegs = legs;
        builtSplitAllocations = allocs;
      }
    }

    setProcessing(true);
    const clientTxId = draftClientTxId;
    const terminalId = getTerminalId();
    const receiptNumber = `KLF-${terminalId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 6)}-${Date.now()
      .toString(36)
      .toUpperCase()}-${Math.floor(1000 + Math.random() * 9000)}`;

    try {
      if (isOnline) {
        const splitLegs = builtSplitLegs;

        const singleMethod =
          paymentMethod === 'CASH'
            ? 'CASH'
            : paymentMethod === 'IN_HOUSE'
            ? 'IN_HOUSE'
            : 'MPESA';

        const res = await apiRequest<{
          sale: any;
          items: any[];
          payments: any[];
        }>('/sales', {
          method: 'POST',
          body: JSON.stringify({
            clientTxId,
            receiptNumber,
            openOrderId:
              activeOrderId && !activeOrderId.startsWith('local-') ? activeOrderId : undefined,
            terminalId,
            items: cart.map((i) => ({
              productId: i.productId,
              flavourId: i.flavourId,
              hasToppings: i.hasToppings,
              quantity: i.quantity,
            })),
            discountAmount,
            discountReason: discountReason || undefined,
            discountAuthorizedBy,
            ...(discountAuthToken ? { discountAuthToken } : {}),
            ...(splitLegs
              ? {
                  payments: splitLegs,
                  ...(builtSplitAllocations ? { splitAllocations: builtSplitAllocations } : {}),
                }
              : {
                  paymentMethod: singleMethod,
                  mpesaMode: singleMethod === 'MPESA' ? 'PAYBILL_MANUAL' : undefined,
                  amountTendered: singleMethod === 'CASH' ? parsedTendered : undefined,
                  inHousePerson: singleMethod === 'IN_HOUSE' ? inHousePerson.trim() : undefined,
                  inHouseStatus: singleMethod === 'IN_HOUSE' ? inHouseStatus : undefined,
                  inHousePaidMethod:
                    singleMethod === 'IN_HOUSE' && inHouseStatus === 'PAID' ? inHousePaidMethod : undefined,
                  transactionReference:
                    singleMethod === 'IN_HOUSE' && inHouseStatus === 'PAID' && inHouseRef.trim()
                      ? inHouseRef.trim()
                      : singleMethod === 'MPESA' && mpesaRef.trim()
                      ? mpesaRef.trim()
                      : undefined,
                }),
          }),
        });

        const pay = res.payments[0];
        const mpesaLeg = res.payments.find((p) => p.method === 'MPESA');
        if (mpesaLeg) {
          setPendingMpesaSale({
            saleId: res.sale.id,
            receiptNumber: res.sale.receipt_number,
            accountReference: mpesaLeg.account_reference,
            mode: mpesaLeg.mpesa_mode || 'PAYBILL_MANUAL',
            status: mpesaLeg.status,
            resultDesc: mpesaLeg.result_desc,
            mpesaReceipt: mpesaLeg.mpesa_receipt_number,
          });
        }
        const allPaid = res.payments.every((p) => p.status === 'PAID');
        setReceipt({
          receiptNumber: res.sale.receipt_number,
          soldAt: res.sale.sold_at,
          terminalId: res.sale.terminal_id,
          cashierName: user!.full_name,
          items: res.items.map((it) => ({
            productName: it.product_name_snapshot,
            categoryName:
              cart.find((c) => c.productId === it.product_id)?.categoryName ??
              products.find((p) => p.id === it.product_id)?.category_name ??
              null,
            flavourName: it.flavour_name_snapshot,
            hasToppings: it.has_toppings,
            quantity: it.quantity,
            unitPrice: Number(it.unit_price),
            lineTotal: Number(it.line_total),
          })),
          subtotal: Number(res.sale.subtotal),
          discountAmount: Number(res.sale.discount_amount),
          taxRate: Number(res.sale.tax_rate),
          taxAmount: Number(res.sale.tax_amount),
          totalAmount: Number(res.sale.total_amount),
          paymentMethod: res.payments.length > 1 ? res.payments.map((p) => p.method).join(' + ') : pay.method,
          paymentStatus: allPaid ? 'PAID' : 'PENDING',
          inHousePerson: pay.in_house_person ?? null,
          payments: res.payments.map((p) => ({
            method: p.method,
            amount: Number(p.amount),
            status: p.status,
            transaction_reference: p.transaction_reference,
          })),
          transactionReference: pay.transaction_reference,
          amountTendered: pay.amount_tendered !== null ? Number(pay.amount_tendered) : null,
          changeGiven: pay.change_given !== null ? Number(pay.change_given) : null,
        });

        if (activeOrderId?.startsWith('local-')) {
          await removeLocalOpenOrder(activeOrderId);
        }
        await loadOpenOrders();
        await refreshCatalog();
      } else {
        // Offline Sale (Cash, In-House, Pending M-Pesa, or Split Bill) -> IndexedDB
        const soldAt = new Date().toISOString();
        const offlineItems = cart.map((i) => ({
          productId: i.productId,
          productName: i.productName,
          categoryName: i.categoryName,
          flavourId: i.flavourId,
          flavourName: i.flavourName,
          hasToppings: i.hasToppings,
          quantity: i.quantity,
          unitPrice: i.unitPrice,
          lineTotal: i.unitPrice * i.quantity,
        }));

        const offlineMethod: 'CASH' | 'MPESA' | 'IN_HOUSE' | 'SPLIT' =
          paymentMethod === 'SPLIT'
            ? 'SPLIT'
            : paymentMethod === 'IN_HOUSE'
            ? 'IN_HOUSE'
            : paymentMethod === 'CASH'
            ? 'CASH'
            : 'MPESA';

        const offlinePayments: PendingOfflinePaymentLeg[] =
          builtSplitLegs ??
          [
            offlineMethod === 'CASH'
              ? {
                  clientPaymentId: uuidv4(),
                  method: 'CASH',
                  amount: totalAmount,
                  amountTendered: parsedTendered,
                }
              : offlineMethod === 'IN_HOUSE'
              ? {
                  clientPaymentId: uuidv4(),
                  method: 'IN_HOUSE',
                  amount: totalAmount,
                  inHousePerson: inHousePerson.trim(),
                  inHouseStatus,
                  inHousePaidMethod: inHouseStatus === 'PAID' ? inHousePaidMethod : undefined,
                  transactionReference: inHouseRef.trim() || undefined,
                }
              : {
                  clientPaymentId: uuidv4(),
                  method: 'MPESA',
                  amount: totalAmount,
                  mpesaMode: 'PAYBILL_MANUAL',
                  transactionReference: mpesaRef.trim() || undefined,
                },
          ];

        await enqueueOfflineSale({
          clientTxId,
          receiptNumber,
          terminalId,
          cashierId: user!.id,
          cashierName: user!.full_name,
          creatorAuthToken: getAuthToken(),
          items: offlineItems,
          subtotal,
          discountAmount,
          discountReason: discountReason || undefined,
          discountAuthorizedBy,
          discountAuthToken,
          taxRate,
          taxAmount,
          totalAmount,
          paymentMethod: offlineMethod,
          payments: offlinePayments,
          splitAllocations: builtSplitAllocations,
          amountTendered: offlineMethod === 'CASH' ? parsedTendered : totalAmount,
          changeGiven: offlineMethod === 'CASH' ? changeDue : 0,
          soldAt,
          syncStatus: 'PENDING',
        });

        if (activeOrderId) {
          await removeLocalOpenOrder(activeOrderId);
          await loadOpenOrders();
        }
        await refreshPending();

        const hasOfflineMpesa = offlinePayments.some((p) => p.method === 'MPESA');
        setReceipt({
          receiptNumber,
          soldAt,
          terminalId,
          cashierName: user!.full_name,
          items: offlineItems,
          subtotal,
          discountAmount,
          taxRate,
          taxAmount,
          totalAmount,
          paymentMethod:
            offlinePayments.length > 1
              ? offlinePayments.map((p) => p.method).join(' + ')
              : offlineMethod,
          paymentStatus: hasOfflineMpesa ? 'PENDING' : 'PAID',
          inHousePerson: offlineMethod === 'IN_HOUSE' ? inHousePerson.trim() : null,
          payments: offlinePayments.map((p) => ({
            method: p.method,
            amount: p.amount,
            status: p.method === 'MPESA' ? 'PENDING' : 'PAID',
          })),
          amountTendered: offlineMethod === 'CASH' ? parsedTendered : null,
          changeGiven: offlineMethod === 'CASH' ? changeDue : null,
          createdOffline: true,
        });
      }

      resetActiveCart();
    } catch (err: any) {
      setCheckoutError(err?.message || 'Checkout failed');
    } finally {
      setProcessing(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Open Orders Queue Toggle Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-kilifi-cream-border bg-white px-4 py-2.5 shadow-sm">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowOrderQueue((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold transition ${
              showOrderQueue
                ? 'bg-kilifi-pink text-white'
                : 'bg-kilifi-cream-warm text-kilifi-chocolate hover:bg-kilifi-pink-light'
            }`}
          >
            <ClipboardList className="h-4 w-4" />
            Open Orders ({openOrders.length})
          </button>
          {activeOrderRef && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded-full bg-kilifi-pink-light px-3 py-1 text-xs font-semibold text-kilifi-pink">
                Editing: {activeOrderRef} {customerLabel ? `(${customerLabel})` : ''}
              </span>
              {activeOrderId && (user?.role === 'ADMIN' || user?.role === 'MANAGER') && (
                <button
                  type="button"
                  onClick={() => {
                    const found = openOrders.find((o) => o.id === activeOrderId);
                    if (found) handleCancelOpenOrder(found);
                  }}
                  className="rounded-lg border border-red-200 bg-white px-2.5 py-1 text-xs font-semibold text-red-700 hover:bg-red-50"
                >
                  Cancel Order
                </button>
              )}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            value={customerLabel}
            onChange={(e) => setCustomerLabel(e.target.value)}
            placeholder="Customer label (e.g. Table 2 / Ali)"
            className="w-full sm:w-auto rounded-xl border border-kilifi-cream-border bg-kilifi-cream px-3 py-1.5 text-xs focus:border-kilifi-pink focus:outline-none"
          />
          <button
            type="button"
            disabled={cart.length === 0 || orderSaving}
            onClick={handleHoldOrder}
            className="inline-flex items-center gap-1 rounded-xl border border-kilifi-pink bg-white px-3 py-1.5 text-xs font-semibold text-kilifi-pink hover:bg-kilifi-pink-light disabled:opacity-40"
          >
            <PauseCircle className="h-3.5 w-3.5" />
            {orderSaving ? 'Saving...' : activeOrderId ? 'Update Held Order' : 'Hold / Save Order'}
          </button>
          <button
            type="button"
            onClick={resetActiveCart}
            className="rounded-xl border border-kilifi-cream-border px-3 py-1.5 text-xs font-semibold text-kilifi-chocolate hover:bg-kilifi-cream-warm"
          >
            New Order
          </button>
        </div>
      </div>

      {/* Open Orders Queue Drawer */}
      {showOrderQueue && (
        <div className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="font-bold text-sm text-kilifi-chocolate">
              Active Open & Held Orders Queue
            </h3>
            <button
              onClick={loadOpenOrders}
              className="inline-flex items-center gap-1 text-xs font-semibold text-kilifi-pink hover:underline"
            >
              <RefreshCw className="h-3.5 w-3.5" /> Refresh
            </button>
          </div>
          {openOrders.length === 0 ? (
            <p className="text-xs text-kilifi-chocolate-soft">No open or held orders in queue.</p>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              {openOrders.map((ord) => (
                <div
                  key={ord.id}
                  className="rounded-xl border border-kilifi-cream-border bg-kilifi-cream-warm p-3 text-xs space-y-2"
                >
                  <div className="flex justify-between items-start font-bold">
                    <span>{ord.order_reference}</span>
                    <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] text-amber-800">
                      {ord.status}
                    </span>
                  </div>
                  {ord.customer_label && (
                    <div className="font-semibold text-kilifi-pink">{ord.customer_label}</div>
                  )}
                  <div className="text-kilifi-chocolate-soft">
                    {ord.items.reduce((s, i) => s + i.quantity, 0)} item(s) •{' '}
                    <strong>KSh {ord.total_amount.toLocaleString()}</strong>
                  </div>
                  <div className="text-[11px] text-kilifi-chocolate-soft">
                    {new Date(ord.created_at).toLocaleTimeString()} • {ord.cashier_name}
                  </div>
                  <div className="flex gap-2 pt-1">
                    <button
                      onClick={() => handleResumeOrder(ord)}
                      className="flex-1 rounded-lg bg-kilifi-pink py-1.5 font-semibold text-white hover:bg-kilifi-pink-dark"
                    >
                      Resume
                    </button>
                    {(user?.role === 'ADMIN' || user?.role === 'MANAGER') && (
                      <button
                        onClick={() => handleCancelOpenOrder(ord)}
                        className="rounded-lg border border-red-200 px-2 py-1.5 font-semibold text-red-700 hover:bg-red-50"
                      >
                        Cancel
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left: Menu & Flavour Selection (Requirement 2: Categories only, no All Menu) */}
        <div className="lg:col-span-8 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex flex-wrap gap-2">
              {activeCategories.map((cat) => (
                <button
                  key={cat.id}
                  onClick={() => setSelectedCategoryId(cat.id)}
                  className={`rounded-full px-4 py-1.5 text-sm font-semibold transition ${
                    selectedCategoryId === cat.id
                      ? 'bg-kilifi-pink text-white shadow-sm'
                      : 'bg-white border border-kilifi-cream-border text-kilifi-chocolate hover:bg-kilifi-pink-light/50'
                  }`}
                >
                  {cat.name}
                </button>
              ))}
            </div>

            <div className="relative w-full sm:w-64">
              <Search className="absolute left-3 top-2.5 h-4 w-4 text-kilifi-chocolate-soft" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search flavour or item..."
                className="w-full rounded-xl border border-kilifi-cream-border bg-white pl-9 pr-3 py-2 text-sm focus:border-kilifi-pink focus:outline-none"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3.5">
            {filteredProducts.map((product) => {
              const isInStock = product.in_stock ?? product.stock_units > 0;
              return (
                <div
                  key={product.id}
                  className={`group flex flex-col justify-between rounded-2xl border p-4 shadow-sm transition ${
                    isInStock
                      ? 'border-kilifi-cream-border bg-white hover:border-kilifi-pink/50'
                      : 'border-red-200 bg-red-50/40 opacity-75'
                  }`}
                >
                  <div>
                    <ProductThumbnail src={product.image_url} alt={product.name} />
                    <div className="flex items-start justify-between gap-2">
                      <span className="inline-block rounded-full bg-kilifi-pink-light px-2.5 py-0.5 text-[11px] font-semibold text-kilifi-pink">
                        {product.category_name}
                      </span>
                      {/* Remaining available scoops / consumption units */}
                      {(() => {
                        const qty = Math.max(0, Number(product.stock_units ?? 0));
                        const baseUnit = (product.consumption_unit || 'scoop').toLowerCase();
                        const unitLabel = qty === 1 ? baseUnit : `${baseUnit.endsWith('s') ? baseUnit : `${baseUnit}s`}`;
                        return (
                          <span
                            className={`inline-block rounded-full px-2.5 py-0.5 text-[10px] font-bold tracking-wide ${
                              qty > 10
                                ? 'bg-emerald-100 text-emerald-800'
                                : qty > 0
                                ? 'bg-amber-100 text-amber-900'
                                : 'bg-red-100 text-red-700'
                            }`}
                          >
                            {qty} {unitLabel} remaining
                          </span>
                        );
                      })()}
                    </div>
                    <h3 className="mt-2 font-semibold text-base text-kilifi-chocolate">
                      {product.name}
                    </h3>
                    {product.description && (
                      <p className="text-xs font-medium text-kilifi-chocolate-soft mt-0.5">
                        {product.description}
                      </p>
                    )}
                  </div>

                  <div className="mt-4 flex flex-wrap gap-2">
                    {(() => {
                      const plainEnabled = product.plain_enabled ?? true;
                      const toppingsEnabled =
                        (product.toppings_enabled ??
                          Boolean(product.has_toppings_option && product.toppings_price !== null)) &&
                        product.toppings_price !== null;

                      if (plainEnabled && toppingsEnabled) {
                        return (
                          <>
                            <button
                              disabled={!isInStock}
                              onClick={() => handleProductClick(product, false)}
                              className="flex-1 rounded-xl border border-kilifi-cream-border bg-kilifi-cream-warm px-3 py-2 text-xs font-semibold text-kilifi-chocolate hover:bg-kilifi-pink hover:text-white hover:border-kilifi-pink transition disabled:opacity-40 disabled:cursor-not-allowed"
                            >
                              {formatSellingOptionButtonLabel(
                                product.category_name,
                                false,
                                product.base_price
                              )}
                            </button>
                            <button
                              disabled={!isInStock}
                              onClick={() => handleProductClick(product, true)}
                              className="flex-1 inline-flex items-center justify-center gap-1 rounded-xl bg-kilifi-pink-light px-3 py-2 text-xs font-semibold text-kilifi-pink hover:bg-kilifi-pink hover:text-white transition disabled:opacity-40 disabled:cursor-not-allowed"
                            >
                              <Sparkles className="h-3.5 w-3.5" />
                              {formatSellingOptionButtonLabel(
                                product.category_name,
                                true,
                                Number(product.toppings_price)
                              )}
                            </button>
                          </>
                        );
                      }

                      if (toppingsEnabled) {
                        return (
                          <button
                            disabled={!isInStock}
                            onClick={() => handleProductClick(product, true)}
                            className="w-full inline-flex items-center justify-center gap-1 rounded-xl bg-kilifi-pink px-3 py-2 text-xs font-semibold text-white hover:bg-kilifi-pink-dark transition disabled:opacity-40 disabled:cursor-not-allowed"
                          >
                            <Sparkles className="h-3.5 w-3.5" />
                            {isInStock
                              ? formatSellingOptionButtonLabel(
                                  product.category_name,
                                  true,
                                  Number(product.toppings_price)
                                )
                              : 'Unavailable'}
                          </button>
                        );
                      }

                      return (
                        <button
                          disabled={!isInStock}
                          onClick={() => handleProductClick(product, false)}
                          className="w-full rounded-xl bg-kilifi-pink px-3 py-2 text-xs font-semibold text-white hover:bg-kilifi-pink-dark transition disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          {isInStock
                            ? formatSellingOptionButtonLabel(
                                product.category_name,
                                false,
                                product.base_price
                              )
                            : 'Unavailable'}
                        </button>
                      );
                    })()}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Right: Cart & Checkout */}
        <div className="lg:col-span-4">
          <div className="sticky top-20 rounded-3xl border border-kilifi-cream-border bg-white p-5 shadow-md space-y-4">
            <div className="flex items-center justify-between border-b border-kilifi-cream-border pb-3">
              <div className="flex items-center gap-2">
                <ShoppingCart className="h-5 w-5 text-kilifi-pink" />
                <h2 className="font-bold text-lg text-kilifi-chocolate">Current Order</h2>
              </div>
              {cart.length > 0 && (
                <button
                  onClick={() => setCart([])}
                  className="text-xs font-medium text-red-600 hover:underline"
                >
                  Clear
                </button>
              )}
            </div>

            {cart.length === 0 ? (
              <div className="py-10 text-center text-sm text-kilifi-chocolate-soft">
                Select scoops, sundaes, sorbets, or milkshakes to begin checkout.
              </div>
            ) : (
              <div className="max-h-72 overflow-y-auto space-y-2.5 pr-1">
                {cart.map((item) => (
                  <div
                    key={item.key}
                    className="flex items-center justify-between gap-2 rounded-xl bg-kilifi-cream-warm p-2.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="font-semibold text-sm text-kilifi-chocolate truncate">
                        {item.productName}
                        {item.flavourName && item.flavourName !== item.productName
                          ? ` (${item.flavourName})`
                          : ''}
                      </div>
                      <div className="text-xs text-kilifi-chocolate-soft">
                        KSh {item.unitPrice.toLocaleString()}
                        {item.hasToppings
                          ? ` • ${getSellingOptionLabel(item.categoryName, true)}`
                          : isMilkshakeCategory(item.categoryName)
                          ? ' • Small'
                          : ''}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        onClick={() => updateQty(item.key, -1)}
                        className="rounded-lg bg-white p-1 border border-kilifi-cream-border hover:bg-kilifi-pink-light"
                      >
                        <Minus className="h-3.5 w-3.5" />
                      </button>
                      <span className="w-6 text-center text-sm font-bold">{item.quantity}</span>
                      <button
                        onClick={() => updateQty(item.key, 1)}
                        className="rounded-lg bg-white p-1 border border-kilifi-cream-border hover:bg-kilifi-pink-light"
                      >
                        <Plus className="h-3.5 w-3.5" />
                      </button>
                      <button
                        onClick={() => updateQty(item.key, -item.quantity)}
                        className="ml-1 text-kilifi-chocolate-soft hover:text-red-600"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* Totals & Discount */}
            <div className="border-t border-kilifi-cream-border pt-3 space-y-1.5 text-sm">
              <div className="flex justify-between">
                <span className="text-kilifi-chocolate-soft">Subtotal</span>
                <span className="font-semibold">KSh {subtotal.toLocaleString()}</span>
              </div>
              <div className="flex items-center justify-between">
                <button
                  type="button"
                  onClick={handleOpenDiscountModal}
                  disabled={cart.length === 0}
                  className="inline-flex items-center gap-1 text-xs font-semibold text-kilifi-pink hover:underline disabled:opacity-40"
                >
                  <ShieldCheck className="h-3.5 w-3.5" />
                  {discountAmount > 0 ? 'Edit Discount' : 'Apply Admin Discount'}
                </button>
                <span className="font-semibold text-kilifi-pink">
                  - KSh {discountAmount.toLocaleString()}
                </span>
              </div>
              <div className="flex justify-between text-lg font-bold text-kilifi-chocolate pt-2 border-t border-kilifi-cream-border">
                <span>Total</span>
                <span>KSh {totalAmount.toLocaleString()}</span>
              </div>
            </div>

            {/* Payment Method */}
            <div className="space-y-3">
              <div className="grid grid-cols-4 gap-1.5">
                {[
                  { id: 'CASH' as const, label: 'CASH', icon: Banknote },
                  { id: 'MPESA' as const, label: 'M-PESA', icon: Smartphone },
                  { id: 'IN_HOUSE' as const, label: 'IN-HOUSE', icon: Home },
                  { id: 'SPLIT' as const, label: 'SPLIT', icon: Sparkles },
                ].map((m) => {
                  const Icon = m.icon;
                  const disabledOffline = !isOnline && m.id !== 'CASH' && m.id !== 'MPESA';
                  const isSelected = paymentMethod === m.id;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      disabled={disabledOffline}
                      onClick={() => setPaymentMethod(m.id)}
                      className={`flex flex-col items-center justify-center gap-1 rounded-xl border py-2.5 px-1 text-[10px] sm:text-xs font-bold tracking-wide transition ${
                        isSelected
                          ? 'border-kilifi-pink bg-kilifi-pink text-white shadow-sm'
                          : 'border-kilifi-cream-border bg-kilifi-cream text-kilifi-chocolate hover:bg-kilifi-cream-warm'
                      } disabled:opacity-40`}
                    >
                      <Icon className="h-4 w-4 shrink-0" />
                      <span className="truncate">{m.label}</span>
                    </button>
                  );
                })}
              </div>

              {paymentMethod === 'IN_HOUSE' && (
                <div className="space-y-2 rounded-xl bg-kilifi-cream-warm p-3 text-xs">
                  <div className="font-semibold text-kilifi-chocolate">
                    In-House Consumption (Tracked Separately from Normal Sales)
                  </div>
                  <input
                    type="text"
                    required
                    value={inHousePerson}
                    onChange={(e) => setInHousePerson(e.target.value)}
                    placeholder="Person Responsible Name (Required)"
                    className="w-full rounded-lg border border-kilifi-cream-border bg-white px-3 py-2 text-sm focus:border-kilifi-pink focus:outline-none"
                  />
                  <div className="grid grid-cols-2 gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => setInHouseStatus('UNPAID')}
                      className={`rounded-lg border px-2.5 py-1.5 font-semibold transition ${
                        inHouseStatus === 'UNPAID'
                          ? 'border-amber-600 bg-amber-100 text-amber-900'
                          : 'border-kilifi-cream-border bg-white text-kilifi-chocolate-soft'
                      }`}
                    >
                      UNPAID (Pay Later)
                    </button>
                    <button
                      type="button"
                      onClick={() => setInHouseStatus('PAID')}
                      className={`rounded-lg border px-2.5 py-1.5 font-semibold transition ${
                        inHouseStatus === 'PAID'
                          ? 'border-emerald-600 bg-emerald-100 text-emerald-900'
                          : 'border-kilifi-cream-border bg-white text-kilifi-chocolate-soft'
                      }`}
                    >
                      PAID Now
                    </button>
                  </div>
                  {inHouseStatus === 'PAID' && (
                    <div className="grid grid-cols-2 gap-2 pt-1">
                      <select
                        value={inHousePaidMethod}
                        onChange={(e) => setInHousePaidMethod(e.target.value as 'CASH' | 'MPESA')}
                        className="rounded-lg border border-kilifi-cream-border bg-white px-2.5 py-1.5 text-xs"
                      >
                        <option value="CASH">Paid via CASH</option>
                        <option value="MPESA">Paid via M-Pesa</option>
                      </select>
                      <input
                        type="text"
                        value={inHouseRef}
                        onChange={(e) => setInHouseRef(e.target.value)}
                        placeholder="Ref (optional)"
                        className="rounded-lg border border-kilifi-cream-border bg-white px-2.5 py-1.5 text-xs"
                      />
                    </div>
                  )}
                </div>
              )}

              {paymentMethod === 'SPLIT' && (
                <div className="space-y-3 rounded-xl bg-kilifi-cream-warm p-3 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-kilifi-chocolate">
                      Split Bill (Total: KSh {totalAmount.toLocaleString()})
                    </span>
                    <div className="flex gap-1">
                      <button
                        type="button"
                        onClick={() => setSplitType('METHODS')}
                        className={`rounded-lg px-2 py-1 font-semibold border ${
                          splitType === 'METHODS'
                            ? 'bg-kilifi-pink text-white border-kilifi-pink'
                            : 'bg-white border-kilifi-cream-border'
                        }`}
                      >
                        By Method
                      </button>
                      <button
                        type="button"
                        onClick={() => setSplitType('CUSTOMERS')}
                        className={`rounded-lg px-2 py-1 font-semibold border ${
                          splitType === 'CUSTOMERS'
                            ? 'bg-kilifi-pink text-white border-kilifi-pink'
                            : 'bg-white border-kilifi-cream-border'
                        }`}
                      >
                        By Customer
                      </button>
                    </div>
                  </div>

                  {splitType === 'METHODS' ? (
                    <>
                      <div className="grid grid-cols-3 gap-2">
                        <div>
                          <label className="block text-[11px] mb-0.5 font-semibold">Cash (KSh)</label>
                          <input
                            type="number"
                            min={0}
                            value={splitCash}
                            onChange={(e) => setSplitCash(e.target.value)}
                            placeholder="0"
                            className="w-full rounded-lg border bg-white px-2 py-1.5"
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] mb-0.5 font-semibold">M-PESA (KSh)</label>
                          <input
                            type="number"
                            min={0}
                            value={splitMpesa}
                            onChange={(e) => setSplitMpesa(e.target.value)}
                            placeholder="0"
                            className="w-full rounded-lg border bg-white px-2 py-1.5"
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] mb-0.5 font-semibold">In-House (KSh)</label>
                          <input
                            type="number"
                            min={0}
                            value={splitInHouse}
                            onChange={(e) => setSplitInHouse(e.target.value)}
                            placeholder="0"
                            className="w-full rounded-lg border bg-white px-2 py-1.5"
                          />
                        </div>
                      </div>
                      {(() => {
                        const allocated =
                          Number(splitCash || 0) +
                          Number(splitMpesa || 0) +
                          Number(splitInHouse || 0);
                        const rem = Number((totalAmount - allocated).toFixed(2));
                        return (
                          <div
                            className={`flex justify-between font-bold ${
                              rem < -0.01 ? 'text-red-700' : rem === 0 ? 'text-emerald-700' : 'text-amber-800'
                            }`}
                          >
                            <span>{rem < 0 ? 'Overpayment:' : 'Remaining Balance:'}</span>
                            <span>KSh {Math.abs(rem).toLocaleString()}</span>
                          </div>
                        );
                      })()}
                      {Number(splitMpesa) > 0 && (
                        <input
                          type="text"
                          value={mpesaRef}
                          onChange={(e) => setMpesaRef(e.target.value.toUpperCase())}
                          placeholder="M-Pesa transaction reference (optional, e.g. SGR123ABC9)"
                          className="w-full rounded-lg border bg-white px-2.5 py-1.5 text-xs uppercase font-mono"
                        />
                      )}
                      {Number(splitInHouse) > 0 && (
                        <input
                          type="text"
                          value={inHousePerson}
                          onChange={(e) => setInHousePerson(e.target.value)}
                          placeholder="In-House Responsible Person"
                          className="w-full rounded-lg border bg-white px-2 py-1.5"
                        />
                      )}
                    </>
                  ) : (
                    <div className="space-y-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {(['EQUAL', 'CUSTOM', 'ITEM_BASED'] as const).map((m) => (
                          <button
                            key={m}
                            type="button"
                            onClick={() => setCustomerSplitMode(m)}
                            className={`rounded-lg px-2 py-1 text-[11px] font-semibold border ${
                              customerSplitMode === m
                                ? 'bg-kilifi-chocolate text-white border-kilifi-chocolate'
                                : 'bg-white border-kilifi-cream-border'
                            }`}
                          >
                            {m === 'EQUAL' ? 'Equal Split' : m === 'CUSTOM' ? 'Custom Amounts' : 'By Items'}
                          </button>
                        ))}
                        <select
                          value={customerCount}
                          onChange={(e) => {
                            const n = Number(e.target.value);
                            setCustomerCount(n);
                            setCustomerShares((prev) =>
                              Array.from({ length: n }, (_, idx) =>
                                prev[idx] || {
                                  label: `Customer ${idx + 1}`,
                                  amount: '',
                                  method: 'CASH',
                                  phone: '',
                                  inHousePerson: '',
                                  itemKeys: [],
                                }
                              )
                            );
                          }}
                          className="ml-auto rounded-lg border bg-white px-2 py-1 text-[11px]"
                        >
                          {[2, 3, 4, 5].map((n) => (
                            <option key={n} value={n}>
                              {n} Customers
                            </option>
                          ))}
                        </select>
                      </div>

                      {customerShares.map((share, idx) => {
                        const eq = computeEqualShares(customerShares.length, totalAmount);
                        const itemSum = Number(
                          cart
                            .filter((it) => share.itemKeys.includes(it.key))
                            .reduce((s, it) => s + it.unitPrice * it.quantity, 0)
                            .toFixed(2)
                        );
                        const displayAmt =
                          customerSplitMode === 'EQUAL'
                            ? eq[idx]
                            : customerSplitMode === 'ITEM_BASED'
                            ? itemSum
                            : Number(share.amount || 0);

                        return (
                          <div key={idx} className="rounded-xl border border-kilifi-cream-border bg-white p-2 space-y-1.5">
                            <div className="flex items-center gap-1.5">
                              <input
                                type="text"
                                value={share.label}
                                onChange={(e) =>
                                  setCustomerShares((prev) =>
                                    prev.map((s, i) => (i === idx ? { ...s, label: e.target.value } : s))
                                  )
                                }
                                className="w-28 rounded-lg border px-2 py-1 font-semibold"
                              />
                              <select
                                value={share.method}
                                onChange={(e) =>
                                  setCustomerShares((prev) =>
                                    prev.map((s, i) =>
                                      i === idx ? { ...s, method: e.target.value as any } : s
                                    )
                                  )
                                }
                                className="rounded-lg border px-2 py-1"
                              >
                                <option value="CASH">Cash</option>
                                <option value="MPESA">M-Pesa</option>
                                <option value="IN_HOUSE">In-House</option>
                              </select>
                              {customerSplitMode === 'CUSTOM' ? (
                                <input
                                  type="number"
                                  min={0}
                                  value={share.amount}
                                  onChange={(e) =>
                                    setCustomerShares((prev) =>
                                      prev.map((s, i) => (i === idx ? { ...s, amount: e.target.value } : s))
                                    )
                                  }
                                  placeholder="Amount"
                                  className="w-24 ml-auto rounded-lg border px-2 py-1 font-bold"
                                />
                              ) : (
                                <span className="ml-auto font-bold text-kilifi-pink">
                                  KSh {displayAmt.toLocaleString()}
                                </span>
                              )}
                            </div>
                            {share.method === 'IN_HOUSE' && (
                              <input
                                type="text"
                                value={share.inHousePerson}
                                onChange={(e) =>
                                  setCustomerShares((prev) =>
                                    prev.map((s, i) =>
                                      i === idx ? { ...s, inHousePerson: e.target.value } : s
                                    )
                                  )
                                }
                                placeholder="Responsible Person"
                                className="w-full rounded-lg border px-2 py-1"
                              />
                            )}
                            {customerSplitMode === 'ITEM_BASED' && (
                              <div className="flex flex-wrap gap-1 pt-1">
                                {cart.map((it) => {
                                  const checked = share.itemKeys.includes(it.key);
                                  return (
                                    <button
                                      key={it.key}
                                      type="button"
                                      onClick={() =>
                                        setCustomerShares((prev) =>
                                          prev.map((s, i) => {
                                            if (i === idx) {
                                              return {
                                                ...s,
                                                itemKeys: checked
                                                  ? s.itemKeys.filter((k) => k !== it.key)
                                                  : [...s.itemKeys, it.key],
                                              };
                                            }
                                            return {
                                              ...s,
                                              itemKeys: s.itemKeys.filter((k) => k !== it.key),
                                            };
                                          })
                                        )
                                      }
                                      className={`rounded-md px-2 py-0.5 text-[10px] border ${
                                        checked
                                          ? 'bg-kilifi-pink text-white border-kilifi-pink'
                                          : 'bg-kilifi-cream border-kilifi-cream-border'
                                      }`}
                                    >
                                      {it.quantity}x {it.productName} (KSh {(it.unitPrice * it.quantity).toLocaleString()})
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {paymentMethod === 'CASH' && (
                <div className="space-y-2 rounded-xl bg-kilifi-cream-warm p-3">
                  <label className="block text-xs font-semibold text-kilifi-chocolate-soft">
                    Cash Tendered (KSh)
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={amountTendered}
                    onChange={(e) => setAmountTendered(e.target.value)}
                    placeholder={String(totalAmount)}
                    className="w-full rounded-lg border border-kilifi-cream-border bg-white px-3 py-2 text-sm font-semibold focus:border-kilifi-pink focus:outline-none"
                  />
                  <div className="flex justify-between text-xs font-semibold">
                    <span>Change Due:</span>
                    <span className="text-emerald-700">KSh {changeDue.toLocaleString()}</span>
                  </div>
                </div>
              )}

              {paymentMethod === 'MPESA' && (
                <div className="space-y-2 rounded-xl bg-kilifi-cream-warm p-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-kilifi-chocolate">M-PESA (Manual)</span>
                    <span className="text-[11px] text-kilifi-chocolate-soft">Pending Verification</span>
                  </div>
                  <label className="block text-xs font-semibold text-kilifi-chocolate-soft">
                    M-PESA Transaction Reference (Optional)
                  </label>
                  <input
                    type="text"
                    value={mpesaRef}
                    onChange={(e) => setMpesaRef(e.target.value.toUpperCase())}
                    placeholder="e.g. SGR123ABC9"
                    className="w-full rounded-lg border border-kilifi-cream-border bg-white px-3 py-2 text-sm font-mono uppercase focus:border-kilifi-pink focus:outline-none"
                  />
                  <label className="block text-xs font-semibold text-kilifi-chocolate-soft">
                    M-PESA Amount Received (KSh)
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={mpesaAmountReceived}
                    onChange={(e) => setMpesaAmountReceived(e.target.value)}
                    placeholder={String(totalAmount)}
                    className="w-full rounded-lg border border-kilifi-cream-border bg-white px-3 py-2 text-sm font-semibold focus:border-kilifi-pink focus:outline-none"
                  />
                  <div className="flex justify-between text-xs font-semibold">
                    <span>{mpesaOverpayment > 0 ? 'Overpayment:' : 'Remaining Balance:'}</span>
                    <span
                      className={
                        mpesaOverpayment > 0
                          ? 'text-red-700'
                          : mpesaRemaining === 0
                          ? 'text-emerald-700'
                          : 'text-amber-700'
                      }
                    >
                      KSh {(mpesaOverpayment > 0 ? mpesaOverpayment : mpesaRemaining).toLocaleString()}
                    </span>
                  </div>
                  <p className="text-[11px] text-amber-800">
                    Saved as <strong>PENDING</strong> until verified by an authorized Admin, Manager, or Cashier.
                  </p>
                </div>
              )}

              {pendingMpesaSale && (
                <div className="rounded-xl border border-kilifi-cream-border bg-white p-3 text-xs space-y-1.5">
                  <div className="flex items-center justify-between font-bold">
                    <span>M-PESA ({pendingMpesaSale.receiptNumber})</span>
                    <button
                      type="button"
                      onClick={() => refreshMpesaStatus(pendingMpesaSale.saleId)}
                      className="inline-flex items-center gap-1 text-kilifi-pink hover:underline"
                    >
                      <RefreshCw className="h-3 w-3" /> Refresh
                    </button>
                  </div>
                  {pendingMpesaSale.accountReference && (
                    <div className="flex justify-between">
                      <span>Account Ref:</span>
                      <span className="font-mono font-bold text-kilifi-pink">
                        {pendingMpesaSale.accountReference}
                      </span>
                    </div>
                  )}
                  <div className="flex items-center justify-between">
                    <span>Status:</span>
                    <span
                      className={`font-bold ${
                        pendingMpesaSale.status === 'PAID'
                          ? 'text-emerald-700'
                          : pendingMpesaSale.status === 'PENDING'
                          ? 'text-amber-700'
                          : 'text-red-700'
                      }`}
                    >
                      {pendingMpesaSale.status === 'PAID'
                        ? `CONFIRMED (${pendingMpesaSale.mpesaReceipt || 'Verified'})`
                        : pendingMpesaSale.status === 'PENDING'
                        ? 'NOT CONFIRMED'
                        : pendingMpesaSale.status}
                    </span>
                  </div>
                </div>
              )}

              {!isOnline &&
                (paymentMethod === 'MPESA' ||
                  (paymentMethod === 'SPLIT' &&
                    (Number(splitMpesa) > 0 ||
                      (splitType === 'CUSTOMERS' &&
                        customerShares.some((s) => s.method === 'MPESA'))))) && (
                  <div className="rounded-xl border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900">
                    <strong>OFFLINE M-PESA:</strong> Recorded offline as{' '}
                    <strong>PENDING (NOT CONFIRMED)</strong> and will sync when internet connection returns.
                  </div>
                )}

              {checkoutError && (
                <div className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
                  {checkoutError}
                </div>
              )}

              <button
                onClick={handleCheckout}
                disabled={cart.length === 0 || processing}
                className="w-full inline-flex items-center justify-center gap-2 rounded-2xl bg-kilifi-pink py-3.5 text-sm font-bold text-white shadow-md hover:bg-kilifi-pink-dark transition disabled:opacity-50"
              >
                <CheckCircle2 className="h-5 w-5" />
                {processing
                  ? 'Processing...'
                  : isOnline
                  ? `Complete Sale • KSh ${totalAmount.toLocaleString()}`
                  : `Save Offline Sale • KSh ${totalAmount.toLocaleString()}`}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Discount Authorization Modal */}
      {showDiscountModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-3xl bg-white p-6 shadow-2xl border border-kilifi-cream-border space-y-4">
            <h3 className="font-bold text-lg text-kilifi-chocolate">Authorize Discount</h3>
            {authError && (
              <div className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
                {authError}
              </div>
            )}
            <div className="space-y-3">
              <div>
                <label className="block text-xs font-semibold text-kilifi-chocolate-soft mb-1">
                  Discount Amount (KSh)
                </label>
                <input
                  type="number"
                  min={0}
                  max={subtotal}
                  value={pendingDiscountVal}
                  onChange={(e) => setPendingDiscountVal(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-kilifi-chocolate-soft mb-1">
                  Reason
                </label>
                <input
                  type="text"
                  value={pendingDiscountReason}
                  onChange={(e) => setPendingDiscountReason(e.target.value)}
                  placeholder="e.g. Loyalty / Promo"
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2 text-sm"
                />
              </div>

              {!canDirectlyDiscount && (
                <div className="rounded-xl bg-kilifi-cream-warm p-3 space-y-2.5 border border-kilifi-cream-border">
                  <p className="text-xs font-semibold text-kilifi-pink">
                    Admin or Authorized Manager approval required
                  </p>
                  <input
                    type="text"
                    value={authUsername}
                    onChange={(e) => setAuthUsername(e.target.value)}
                    placeholder="Authorizer Username"
                    className="w-full rounded-lg border border-kilifi-cream-border bg-white px-3 py-2 text-sm"
                  />
                  <PasswordInput
                    showLockIcon={false}
                    value={authPassword}
                    onChange={(e) => setAuthPassword(e.target.value)}
                    placeholder="Authorizer Password"
                    className="w-full rounded-lg border border-kilifi-cream-border bg-white px-3 pr-10 py-2 text-sm"
                  />
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={() => setShowDiscountModal(false)}
                className="rounded-xl px-4 py-2 text-sm font-medium text-kilifi-chocolate-soft hover:bg-kilifi-cream-warm"
              >
                Cancel
              </button>
              <button
                onClick={handleApplyDiscount}
                className="rounded-xl bg-kilifi-pink px-4 py-2 text-sm font-semibold text-white hover:bg-kilifi-pink-dark"
              >
                Apply Discount
              </button>
            </div>
          </div>
        </div>
      )}

      {cancelTargetOrder && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => !cancellingOrder && setCancelTargetOrder(null)}
        >
          <div
            className="w-full max-w-sm rounded-2xl border border-kilifi-cream-border bg-white p-5 shadow-xl space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 className="font-bold text-base text-kilifi-chocolate">Cancel Open Order</h3>
                <p className="text-xs text-kilifi-chocolate-soft mt-0.5">
                  {cancelTargetOrder.order_reference} • {cancelTargetOrder.status}
                </p>
              </div>
              <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-[10px] font-semibold text-amber-800">
                KSh {cancelTargetOrder.total_amount.toLocaleString()}
              </span>
            </div>
            <p className="text-xs text-kilifi-chocolate-soft">
              Cancel this uncompleted order ({cancelTargetOrder.items.reduce((s, i) => s + i.quantity, 0)} item(s))? This action is audited and does not delete historical records or create refunds.
            </p>
            <div>
              <label className="block text-xs font-medium text-kilifi-chocolate mb-1">
                Cancellation Reason (required)
              </label>
              <input
                type="text"
                value={cancelReason}
                onChange={(e) => setCancelReason(e.target.value)}
                placeholder="e.g. Customer changed mind"
                maxLength={240}
                className="w-full rounded-xl border border-kilifi-cream-border bg-kilifi-cream px-3 py-2 text-sm focus:border-red-400 focus:outline-none"
                disabled={cancellingOrder}
              />
            </div>
            {cancelError && (
              <div className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
                {cancelError}
              </div>
            )}
            <div className="flex flex-col-reverse sm:flex-row justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setCancelTargetOrder(null)}
                disabled={cancellingOrder}
                className="w-full sm:w-auto rounded-xl border border-kilifi-cream-border px-4 py-2 text-sm font-medium text-kilifi-chocolate-soft hover:bg-kilifi-cream-warm disabled:opacity-50"
              >
                Keep Order
              </button>
              <button
                type="button"
                onClick={handleConfirmCancelOrder}
                disabled={cancellingOrder || cancelReason.trim().length < 3}
                className="w-full sm:w-auto rounded-xl bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-700 disabled:opacity-50"
              >
                {cancellingOrder ? 'Cancelling...' : 'Confirm Cancel Order'}
              </button>
            </div>
          </div>
        </div>
      )}

      <ReceiptModal receipt={receipt} onClose={() => setReceipt(null)} />
    </div>
  );
}
