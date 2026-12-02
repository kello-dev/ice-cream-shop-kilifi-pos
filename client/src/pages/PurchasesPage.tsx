import { useEffect, useMemo, useState } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { Download, FileText, Pencil, Plus, Trash2, Truck } from 'lucide-react';
import { apiRequest } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { useSync } from '../context/SyncContext';
import { enqueueOfflinePurchase, loadDataCache, saveDataCache } from '../db/indexedDb';
import { exportPurchasesWorkbook } from '../utils/excelExport';
import {
  buildGlacierInvoice811853Draft,
  removeInvoiceDraftLine,
  updateInvoiceDraftLine,
  type PreparedSupplierInvoiceDraft,
} from '../utils/invoicePurchaseDraft';

type VatTreatment = 'EXCLUSIVE' | 'INCLUSIVE' | 'EXEMPT';
type DatePreset = 'ALL' | 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'CUSTOM';

export function PurchasesPage() {
  const { user } = useAuth();
  const {
    isOnline,
    products,
    suppliers: cachedSuppliers,
    pendingPurchases,
    lastSyncedAt,
    refreshCatalog,
    refreshPending,
  } = useSync();
  const [suppliers, setSuppliers] = useState<any[]>(cachedSuppliers);
  const [purchases, setPurchases] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [successMessage, setSuccessMessage] = useState('');
  const [isCachedView, setIsCachedView] = useState(false);
  const [cacheUpdatedAt, setCacheUpdatedAt] = useState<string | null>(null);

  // Filters & Excel Export
  const [datePreset, setDatePreset] = useState<DatePreset>('ALL');
  const [filterFrom, setFilterFrom] = useState('');
  const [filterTo, setFilterTo] = useState('');
  const [filterSupplierId, setFilterSupplierId] = useState('');
  const [filterProductId, setFilterProductId] = useState('');
  const [exportingExcel, setExportingExcel] = useState(false);

  // Product Packet-to-Scoop purchase form (create + edit)
  const [showPurchaseModal, setShowPurchaseModal] = useState(false);
  const [editingPurchaseId, setEditingPurchaseId] = useState<string | null>(null);
  const [editReason, setEditReason] = useState('');
  const [productId, setProductId] = useState('');
  const [supplierId, setSupplierId] = useState('');
  const [packetsPurchased, setPacketsPurchased] = useState('1');
  const [scoopsPerPacket, setScoopsPerPacket] = useState('23');
  const [purchaseUnit, setPurchaseUnit] = useState('Packet');
  const [vatTreatment, setVatTreatment] = useState<VatTreatment>('EXCLUSIVE');
  const [enteredAmount, setEnteredAmount] = useState('');
  const [deletePurchaseTarget, setDeletePurchaseTarget] = useState<any | null>(null);
  const [deletePurchaseReason, setDeletePurchaseReason] = useState('');
  const [deletingPurchase, setDeletingPurchase] = useState(false);
  const [deletePurchaseError, setDeletePurchaseError] = useState('');

  const isAdmin = user?.role === 'ADMIN';

  const handleDeletePurchase = async () => {
    if (!deletePurchaseTarget || deletingPurchase) return;
    setDeletePurchaseError('');
    setDeletingPurchase(true);
    try {
      const res = await apiRequest<{ message: string }>(
        `/purchases/product-stock/${deletePurchaseTarget.id}`,
        {
          method: 'DELETE',
          body: JSON.stringify({ reason: deletePurchaseReason.trim() }),
        }
      );
      setSuccessMessage(res.message);
      setDeletePurchaseTarget(null);
      setDeletePurchaseReason('');
      await Promise.all([loadData(), refreshCatalog()]);
    } catch (err: any) {
      setDeletePurchaseError(err?.message || 'Failed to delete purchase record');
    } finally {
      setDeletingPurchase(false);
    }
  };
  const [purchaseDate, setPurchaseDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [notes, setNotes] = useState('');
  const [clientPurchaseId, setClientPurchaseId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [modalError, setModalError] = useState('');

  // Supplier modal
  const [showSupplierModal, setShowSupplierModal] = useState(false);
  const [supName, setSupName] = useState('');
  const [supContact, setSupContact] = useState('');
  const [supPhone, setSupPhone] = useState('');

  // Supplier Invoice Draft modal
  const [invoiceDraft, setInvoiceDraft] = useState<PreparedSupplierInvoiceDraft | null>(null);
  const [invoiceConfirmed, setInvoiceConfirmed] = useState(false);
  const [invoiceSubmitting, setInvoiceSubmitting] = useState(false);
  const [invoiceSubmittedIds, setInvoiceSubmittedIds] = useState<Record<string, boolean>>({});
  const [invoiceSubmitError, setInvoiceSubmitError] = useState('');
  const [editingDraftLineId, setEditingDraftLineId] = useState<string | null>(null);
  const [draftLinePackets, setDraftLinePackets] = useState('');
  const [draftLineScoops, setDraftLineScoops] = useState('');
  const [draftLineSubtotal, setDraftLineSubtotal] = useState('');

  const loadData = async () => {
    setLoading(true);
    setError('');
    try {
      if (navigator.onLine) {
        const [supRes, purRes] = await Promise.all([
          apiRequest<{ suppliers: any[] }>('/purchases/suppliers'),
          apiRequest<{ purchases: any[] }>('/purchases/product-stock'),
        ]);
        setSuppliers(supRes.suppliers);
        setPurchases(purRes.purchases);
        setIsCachedView(false);
        setCacheUpdatedAt(new Date().toISOString());
        void saveDataCache('purchases', {
          suppliers: supRes.suppliers,
          purchases: purRes.purchases,
        }).catch(() => {});
        return;
      }
    } catch {
      // Fallback to cached IndexedDB purchases
    } finally {
      setLoading(false);
    }

    const cached = await loadDataCache<{ suppliers: any[]; purchases: any[] }>('purchases');
    if (cached) {
      setSuppliers(cached.data.suppliers || cachedSuppliers);
      setPurchases(cached.data.purchases || []);
      setIsCachedView(true);
      setCacheUpdatedAt(cached.updatedAt);
    } else {
      setSuppliers(cachedSuppliers);
      setPurchases([]);
      setIsCachedView(true);
    }
  };

  useEffect(() => {
    loadData();
  }, [isOnline]);

  const applyDatePreset = (preset: DatePreset) => {
    setDatePreset(preset);
    const today = new Date();
    const fmt = (d: Date) => d.toISOString().slice(0, 10);
    if (preset === 'DAILY') {
      const t = fmt(today);
      setFilterFrom(t);
      setFilterTo(t);
    } else if (preset === 'WEEKLY') {
      const w = new Date(today);
      w.setDate(today.getDate() - 6);
      setFilterFrom(fmt(w));
      setFilterTo(fmt(today));
    } else if (preset === 'MONTHLY') {
      const m = new Date(today);
      m.setDate(today.getDate() - 29);
      setFilterFrom(fmt(m));
      setFilterTo(fmt(today));
    } else if (preset === 'ALL') {
      setFilterFrom('');
      setFilterTo('');
    }
  };

  const mergedPurchases = useMemo(() => {
    const offlineRows = pendingPurchases.map((p) => ({
      id: p.clientPurchaseId,
      client_purchase_id: p.clientPurchaseId,
      product_id: p.productId,
      product_name: p.productName,
      category_name: p.categoryName,
      supplier_id: p.supplierId,
      supplier_name: p.supplierName || 'Direct / No Supplier',
      packets_purchased: p.packetsPurchased,
      scoops_per_packet_snapshot: p.scoopsPerPacket,
      total_scoops_received: Math.round(p.packetsPurchased * p.scoopsPerPacket),
      purchase_unit: p.purchaseUnit,
      subtotal: p.subtotal,
      vat_treatment: p.vatTreatment,
      vat_rate: p.vatRate,
      vat_amount: p.vatAmount,
      total_cost: p.totalCost,
      cost_per_scoop:
        Math.round(p.packetsPurchased * p.scoopsPerPacket) > 0
          ? p.totalCost / Math.round(p.packetsPurchased * p.scoopsPerPacket)
          : 0,
      purchase_date: p.purchaseDate,
      notes: p.notes,
      actor_name: p.actorName,
      is_offline_pending: true,
      syncStatus: p.syncStatus,
      lastError: p.lastError,
    }));
    return [...offlineRows, ...purchases];
  }, [pendingPurchases, purchases]);

  const filteredPurchases = useMemo(() => {
    const fromMs = filterFrom ? new Date(`${filterFrom}T00:00:00`).getTime() : null;
    const toMs = filterTo ? new Date(`${filterTo}T23:59:59.999`).getTime() : null;
    return mergedPurchases.filter((p) => {
      const dt = new Date(p.purchase_date || p.created_at).getTime();
      if (fromMs !== null && dt < fromMs) return false;
      if (toMs !== null && dt > toMs) return false;
      if (filterSupplierId && p.supplier_id !== filterSupplierId) return false;
      if (filterProductId && p.product_id !== filterProductId) return false;
      return true;
    });
  }, [mergedPurchases, filterFrom, filterTo, filterSupplierId, filterProductId]);

  const handleExportExcel = async () => {
    setExportingExcel(true);
    setError('');
    try {
      let exportRows = filteredPurchases;
      let auditHistory: any[] = [];
      let offlineMode = !navigator.onLine || isCachedView;

      if (navigator.onLine) {
        try {
          const qs = new URLSearchParams();
          if (filterFrom) qs.set('from', new Date(`${filterFrom}T00:00:00`).toISOString());
          if (filterTo) qs.set('to', new Date(`${filterTo}T23:59:59.999`).toISOString());
          if (filterSupplierId) qs.set('supplierId', filterSupplierId);
          if (filterProductId) qs.set('productId', filterProductId);

          const res = await apiRequest<{ purchases: any[]; auditHistory: any[] }>(
            `/purchases/product-stock/export?${qs.toString()}`
          );
          const pendingFiltered = filteredPurchases.filter((p) => p.is_offline_pending);
          exportRows = [...pendingFiltered, ...res.purchases];
          auditHistory = res.auditHistory || [];
          offlineMode = false;
        } catch {
          offlineMode = true;
        }
      }

      const supLabel = filterSupplierId
        ? suppliers.find((s) => s.id === filterSupplierId)?.name || 'Selected Supplier'
        : 'All Suppliers';
      const prodLabel = filterProductId
        ? products.find((p) => p.id === filterProductId)?.name || 'Selected Product'
        : 'All Products';
      const dateLabel =
        filterFrom || filterTo
          ? `${filterFrom || 'Start'} to ${filterTo || 'Today'} (${datePreset})`
          : 'All Dates';

      await exportPurchasesWorkbook(exportRows, auditHistory, {
        dateRangeLabel: dateLabel,
        supplierFilterLabel: supLabel,
        productFilterLabel: prodLabel,
        isOffline: offlineMode,
        lastSyncedAt: cacheUpdatedAt || lastSyncedAt,
        pendingOfflineCount: pendingPurchases.length,
      });
      setSuccessMessage(
        `Exported ${exportRows.length} purchase records to Excel (.xlsx)${
          offlineMode ? ' using locally cached offline data' : ''
        }.`
      );
    } catch (err: any) {
      setError(err?.message || 'Failed to generate Excel workbook');
    } finally {
      setExportingExcel(false);
    }
  };

  const openPurchaseModal = () => {
    setError('');
    setModalError('');
    setSuccessMessage('');
    setEditingPurchaseId(null);
    setEditReason('');
    const first = products[0];
    setProductId(first?.id || '');
    setScoopsPerPacket(String(first?.scoops_per_packet || 1));
    setPurchaseUnit(first?.purchase_unit || 'Packet');
    setSupplierId('');
    setPacketsPurchased('1');
    setVatTreatment('EXCLUSIVE');
    setEnteredAmount('');
    setPurchaseDate(new Date().toISOString().slice(0, 10));
    setNotes('');
    setClientPurchaseId(uuidv4());
    setShowPurchaseModal(true);
  };

  const openEditPurchaseModal = (p: any) => {
    setError('');
    setModalError('');
    setSuccessMessage('');
    setEditingPurchaseId(p.id);
    setEditReason('');
    setProductId(p.product_id);
    setSupplierId(p.supplier_id || '');
    setPacketsPurchased(String(p.packets_purchased));
    setScoopsPerPacket(String(p.scoops_per_packet_snapshot));
    setPurchaseUnit(p.purchase_unit || 'Packet');
    const treatment: VatTreatment =
      p.vat_treatment === 'EXCLUSIVE' || p.vat_treatment === 'INCLUSIVE' || p.vat_treatment === 'EXEMPT'
        ? p.vat_treatment
        : 'EXEMPT';
    setVatTreatment(treatment);
    setEnteredAmount(
      treatment === 'EXCLUSIVE'
        ? String(p.subtotal ?? p.total_cost)
        : String(p.total_cost)
    );
    setPurchaseDate(new Date(p.purchase_date).toISOString().slice(0, 10));
    setNotes(p.notes || '');
    setShowPurchaseModal(true);
  };

  const handleProductChange = (id: string) => {
    setProductId(id);
    const prod = products.find((p) => p.id === id);
    if (prod) {
      setScoopsPerPacket(String(prod.scoops_per_packet || 1));
      setPurchaseUnit(prod.purchase_unit || 'Packet');
    }
  };

  const eqScoops = Math.round(Number(packetsPurchased || 0) * Number(scoopsPerPacket || 0));
  const rawAmt = Number(enteredAmount || 0);
  const calcSubtotal =
    vatTreatment === 'EXCLUSIVE'
      ? Number(rawAmt.toFixed(2))
      : vatTreatment === 'INCLUSIVE'
      ? Number((rawAmt / 1.16).toFixed(2))
      : Number(rawAmt.toFixed(2));
  const calcVat =
    vatTreatment === 'EXCLUSIVE'
      ? Number((calcSubtotal * 0.16).toFixed(2))
      : vatTreatment === 'INCLUSIVE'
      ? Number((rawAmt - calcSubtotal).toFixed(2))
      : 0;
  const calcTotalCost =
    vatTreatment === 'EXCLUSIVE'
      ? Number((calcSubtotal + calcVat).toFixed(2))
      : Number(rawAmt.toFixed(2));
  const costPerScoop = eqScoops > 0 && calcTotalCost > 0 ? calcTotalCost / eqScoops : 0;

  const handleSavePurchase = async () => {
    if (submitting) return;
    setError('');
    setModalError('');
    setSuccessMessage('');

    const pkt = Number(packetsPurchased);
    const rate = Number(scoopsPerPacket);
    const amt = enteredAmount.trim() === '' ? 0 : Number(enteredAmount);

    if (!productId) {
      setModalError('Please select a product.');
      return;
    }
    if (!Number.isFinite(pkt) || pkt <= 0) {
      setModalError('Packets purchased must be a positive number.');
      return;
    }
    if (!Number.isFinite(rate) || rate <= 0) {
      setModalError('Scoops per packet must be a positive number.');
      return;
    }
    if (Math.round(pkt * rate) <= 0) {
      setModalError('Total equivalent scoops must be at least 1.');
      return;
    }
    if (!Number.isFinite(amt) || amt < 0) {
      setModalError('Purchase amount must be 0 or greater.');
      return;
    }
    if (editingPurchaseId && editReason.trim().length < 3) {
      setModalError('An edit reason (at least 3 characters) is required for audit trail.');
      return;
    }

    setSubmitting(true);
    try {
      const payload = {
        productId,
        supplierId: supplierId || null,
        packetsPurchased: pkt,
        scoopsPerPacket: rate,
        purchaseUnit: purchaseUnit.trim() || 'Packet',
        vatTreatment,
        vatRate: vatTreatment === 'EXEMPT' ? 0 : 0.16,
        subtotal: vatTreatment === 'EXCLUSIVE' ? calcSubtotal : undefined,
        totalCost: vatTreatment === 'EXCLUSIVE' ? undefined : calcTotalCost,
        purchaseDate: purchaseDate ? new Date(purchaseDate).toISOString() : undefined,
        notes: notes || undefined,
      };

      const prod = products.find((p) => p.id === productId);
      const prodName = prod?.name || 'Product';
      if (!navigator.onLine) {
        if (editingPurchaseId) {
          setModalError('Editing existing server purchases requires an internet connection.');
          return;
        }
        const supName = suppliers.find((s) => s.id === supplierId)?.name || 'Direct / No Supplier';
        const cid = clientPurchaseId || uuidv4();
        await enqueueOfflinePurchase({
          clientPurchaseId: cid,
          productId,
          productName: prodName,
          categoryName: prod?.category_name || '',
          supplierId: supplierId || null,
          supplierName: supName,
          packetsPurchased: pkt,
          scoopsPerPacket: rate,
          purchaseUnit: purchaseUnit.trim() || 'Packet',
          subtotal: calcSubtotal,
          vatTreatment,
          vatRate: vatTreatment === 'EXEMPT' ? 0 : 0.16,
          vatAmount: calcVat,
          totalCost: calcTotalCost,
          purchaseDate: purchaseDate ? new Date(purchaseDate).toISOString() : new Date().toISOString(),
          notes: notes || undefined,
          actorName: user?.full_name || 'Staff',
          createdAt: new Date().toISOString(),
          syncStatus: 'PENDING',
        });
        await refreshPending();
        setShowPurchaseModal(false);
        setSuccessMessage(
          `Saved purchase offline (${pkt} ${purchaseUnit}(s) / ${eqScoops} scoops for ${prodName}). Queued for server sync.`
        );
        return;
      }

      if (editingPurchaseId) {
        const res = await apiRequest<{ purchase: any }>(
          `/purchases/product-stock/${editingPurchaseId}`,
          {
            method: 'PATCH',
            body: JSON.stringify({ ...payload, editReason: editReason.trim() }),
          }
        );
        setShowPurchaseModal(false);
        setSuccessMessage(
          `Updated purchase for ${prodName}: ${res.purchase?.total_scoops_received ?? eqScoops} scoops (Total incl. VAT: KSh ${(res.purchase?.total_cost ?? calcTotalCost).toLocaleString()}).`
        );
      } else {
        const res = await apiRequest<{ purchase: any }>('/purchases/product-stock', {
          method: 'POST',
          body: JSON.stringify({ ...payload, clientPurchaseId: clientPurchaseId || undefined }),
        });
        setShowPurchaseModal(false);
        setSuccessMessage(
          `Saved purchase: ${pkt} ${purchaseUnit}(s) (${res.purchase?.total_scoops_received ?? eqScoops} scoops) added to ${prodName}.`
        );
      }
      await loadData();
      await refreshCatalog();
    } catch (err: any) {
      setModalError(err?.message || 'Failed to save stock purchase.');
    } finally {
      setSubmitting(false);
    }
  };

  const openInvoiceDraftModal = () => {
    setError('');
    setSuccessMessage('');
    setInvoiceConfirmed(false);
    setInvoiceSubmitError('');
    setInvoiceSubmittedIds({});
    setInvoiceDraft(buildGlacierInvoice811853Draft(products, suppliers, uuidv4));
  };

  const handleSubmitInvoiceDraft = async () => {
    if (!invoiceDraft || !invoiceConfirmed || invoiceSubmitting) return;
    setInvoiceSubmitError('');
    setInvoiceSubmitting(true);
    try {
      for (const line of invoiceDraft.lines) {
        if (!line.productId || invoiceSubmittedIds[line.clientPurchaseId]) continue;
        await apiRequest<{ purchase: any }>('/purchases/product-stock', {
          method: 'POST',
          body: JSON.stringify({
            productId: line.productId,
            supplierId: invoiceDraft.supplierId,
            packetsPurchased: line.packetsPurchased,
            scoopsPerPacket: line.scoopsPerPacket,
            purchaseUnit: line.purchaseUnit,
            vatTreatment: line.vatTreatment,
            vatRate: line.vatRate,
            subtotal: line.subtotal,
            purchaseDate: new Date(invoiceDraft.purchaseDate).toISOString(),
            notes: line.notes,
            clientPurchaseId: line.clientPurchaseId,
          }),
        });
        setInvoiceSubmittedIds((prev) => ({ ...prev, [line.clientPurchaseId]: true }));
      }
      setInvoiceDraft(null);
      setSuccessMessage(
        `Recorded ${invoiceDraft.lines.length} purchase lines from Invoice #${invoiceDraft.invoiceNumber}.`
      );
      await Promise.all([loadData(), refreshCatalog()]);
    } catch (err: any) {
      setInvoiceSubmitError(err?.message || 'Failed while submitting invoice line');
    } finally {
      setInvoiceSubmitting(false);
    }
  };

  const handleCreateSupplier = async () => {
    setError('');
    try {
      await apiRequest('/purchases/suppliers', {
        method: 'POST',
        body: JSON.stringify({ name: supName, contact_person: supContact, phone: supPhone }),
      });
      setShowSupplierModal(false);
      setSupName('');
      setSupContact('');
      setSupPhone('');
      await loadData();
    } catch (err: any) {
      setError(err?.message || 'Failed to create supplier');
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-2xl font-bold text-kilifi-chocolate">
            Purchases & Packet-to-Scoop Inventory
          </h2>
          <p className="text-xs text-kilifi-chocolate-soft">
            Record packet purchases with per-product conversion rates into scoops and cost per scoop
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            onClick={handleExportExcel}
            disabled={exportingExcel}
            className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-300 bg-emerald-50 px-3.5 py-2 text-sm font-semibold text-emerald-800 hover:bg-emerald-100 disabled:opacity-50"
          >
            <Download className="h-4 w-4" />
            {exportingExcel ? 'Exporting...' : 'Download Excel (.xlsx)'}
          </button>
          <button
            onClick={() => setShowSupplierModal(true)}
            disabled={!isOnline}
            className="inline-flex items-center gap-1.5 rounded-xl border border-kilifi-cream-border bg-white px-3.5 py-2 text-sm font-medium hover:bg-kilifi-cream-warm disabled:opacity-50"
          >
            <Truck className="h-4 w-4" /> Add Supplier
          </button>
          <button
            onClick={openInvoiceDraftModal}
            className="inline-flex items-center gap-1.5 rounded-xl border border-kilifi-pink bg-white px-3.5 py-2 text-sm font-semibold text-kilifi-pink hover:bg-kilifi-pink-light"
          >
            <FileText className="h-4 w-4" /> Invoice #811853 Draft
          </button>
          <button
            onClick={openPurchaseModal}
            className="inline-flex items-center gap-1.5 rounded-xl bg-kilifi-pink px-4 py-2 text-sm font-semibold text-white hover:bg-kilifi-pink-dark"
          >
            <Plus className="h-4 w-4" /> Record Stock Purchase
          </button>
        </div>
      </div>

      {(!isOnline || isCachedView) && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900">
          <strong>OFFLINE DATA:</strong> Showing locally cached purchases
          {pendingPurchases.length > 0 ? ` + ${pendingPurchases.length} pending sync` : ''}.
          {cacheUpdatedAt ? ` Last synced: ${new Date(cacheUpdatedAt).toLocaleString()}` : ''}
        </div>
      )}

      <div className="rounded-2xl border border-kilifi-cream-border bg-white p-3 shadow-sm flex flex-wrap items-center gap-2 text-xs">
        {(['ALL', 'DAILY', 'WEEKLY', 'MONTHLY'] as DatePreset[]).map((preset) => (
          <button
            key={preset}
            type="button"
            onClick={() => applyDatePreset(preset)}
            className={`rounded-xl px-2.5 py-1.5 font-semibold border transition ${
              datePreset === preset
                ? 'bg-kilifi-pink text-white border-kilifi-pink'
                : 'bg-white text-kilifi-chocolate border-kilifi-cream-border hover:bg-kilifi-cream'
            }`}
          >
            {preset === 'ALL'
              ? 'All Dates'
              : preset === 'DAILY'
              ? 'Daily'
              : preset === 'WEEKLY'
              ? 'Weekly'
              : 'Monthly'}
          </button>
        ))}
        <input
          type="date"
          value={filterFrom}
          onChange={(e) => {
            setDatePreset('CUSTOM');
            setFilterFrom(e.target.value);
          }}
          className="rounded-xl border border-kilifi-cream-border px-2.5 py-1.5"
        />
        <input
          type="date"
          value={filterTo}
          onChange={(e) => {
            setDatePreset('CUSTOM');
            setFilterTo(e.target.value);
          }}
          className="rounded-xl border border-kilifi-cream-border px-2.5 py-1.5"
        />
        <select
          value={filterSupplierId}
          onChange={(e) => setFilterSupplierId(e.target.value)}
          className="rounded-xl border border-kilifi-cream-border px-2.5 py-1.5"
        >
          <option value="">All Suppliers</option>
          {suppliers.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        <select
          value={filterProductId}
          onChange={(e) => setFilterProductId(e.target.value)}
          className="rounded-xl border border-kilifi-cream-border px-2.5 py-1.5"
        >
          <option value="">All Products</option>
          {products.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <span className="ml-auto text-kilifi-chocolate-soft font-semibold">
          Showing {filteredPurchases.length} record{filteredPurchases.length === 1 ? '' : 's'}
        </span>
      </div>

      {error && (
        <div className="rounded-xl bg-red-50 border border-red-200 px-4 py-2.5 text-sm text-red-700">
          {error}
        </div>
      )}

      {successMessage && (
        <div className="rounded-xl bg-emerald-50 border border-emerald-200 px-4 py-2.5 text-sm font-medium text-emerald-800">
          {successMessage}
        </div>
      )}

      <div className="rounded-2xl border border-kilifi-cream-border bg-white shadow-sm overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-kilifi-cream-border bg-kilifi-cream-warm text-xs uppercase text-kilifi-chocolate-soft">
            <tr>
              <th className="px-4 py-3">Date</th>
              <th className="px-4 py-3">Product / Flavour</th>
              <th className="px-4 py-3">Packets</th>
              <th className="px-4 py-3">Scoops / Packet</th>
              <th className="px-4 py-3">Total Scoops</th>
              <th className="px-4 py-3">Subtotal (excl. VAT)</th>
              <th className="px-4 py-3">VAT (16%)</th>
              <th className="px-4 py-3">Total Cost</th>
              <th className="px-4 py-3">Cost / Scoop</th>
              <th className="px-4 py-3">Supplier</th>
              <th className="px-4 py-3 text-right">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-kilifi-cream-border text-xs">
            {loading ? (
              <tr>
                <td colSpan={11} className="px-4 py-8 text-center text-kilifi-chocolate-soft">
                  Loading purchase history...
                </td>
              </tr>
            ) : filteredPurchases.length === 0 ? (
              <tr>
                <td colSpan={11} className="px-4 py-8 text-center text-kilifi-chocolate-soft">
                  No stock purchases match the selected filters.
                </td>
              </tr>
            ) : (
              filteredPurchases.map((p) => (
                <tr key={p.id} className="hover:bg-kilifi-cream-warm/40">
                  <td className="px-4 py-3">
                    <div>{new Date(p.purchase_date).toLocaleDateString()}</div>
                    {p.is_offline_pending && (
                      <span className="inline-block mt-0.5 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-800">
                        PENDING SYNC
                      </span>
                    )}
                    {p.edited_at && (
                      <div className="text-[10px] text-amber-700 font-medium">
                        Edited {new Date(p.edited_at).toLocaleDateString()}
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-3 font-semibold">
                    {p.product_name}{' '}
                    <span className="font-normal text-kilifi-chocolate-soft">({p.category_name})</span>
                  </td>
                  <td className="px-4 py-3">
                    {p.packets_purchased} {p.purchase_unit}(s)
                  </td>
                  <td className="px-4 py-3">{p.scoops_per_packet_snapshot}</td>
                  <td className="px-4 py-3 font-bold text-emerald-700">
                    +{p.total_scoops_received} {p.consumption_unit}(s)
                  </td>
                  <td className="px-4 py-3">KSh {(p.subtotal ?? p.total_cost).toLocaleString()}</td>
                  <td className="px-4 py-3">
                    KSh {(p.vat_amount ?? 0).toLocaleString()}
                    <span className="ml-1 text-[10px] text-kilifi-chocolate-soft">
                      ({p.vat_treatment || 'EXEMPT'})
                    </span>
                  </td>
                  <td className="px-4 py-3 font-semibold">KSh {p.total_cost.toLocaleString()}</td>
                  <td className="px-4 py-3 font-semibold text-kilifi-pink">
                    KSh {p.cost_per_scoop.toFixed(2)}
                  </td>
                  <td className="px-4 py-3">{p.supplier_name || '—'}</td>
                  <td className="px-4 py-3 text-right">
                    {!p.is_offline_pending && (
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          onClick={() => openEditPurchaseModal(p)}
                          className="inline-flex items-center gap-1 rounded-lg border border-kilifi-cream-border px-2.5 py-1 text-[11px] font-semibold text-kilifi-chocolate hover:bg-kilifi-cream-warm"
                        >
                          <Pencil className="h-3 w-3" /> Edit
                        </button>
                        {isAdmin && (
                          <button
                            onClick={() => {
                              setDeletePurchaseError('');
                              setDeletePurchaseReason('');
                              setDeletePurchaseTarget(p);
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-red-200 bg-red-50 px-2.5 py-1 text-[11px] font-semibold text-red-700 hover:bg-red-100"
                          >
                            <Trash2 className="h-3 w-3" /> Delete
                          </button>
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Record Packet-to-Scoop Purchase Modal */}
      {showPurchaseModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-3xl bg-white p-6 shadow-2xl space-y-4">
            <h3 className="font-bold text-lg text-kilifi-chocolate">
              {editingPurchaseId
                ? 'Edit Stock Purchase (Audit Logged)'
                : 'Record Stock Purchase (Packet → Scoop)'}
            </h3>
            {modalError && (
              <div className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
                {modalError}
              </div>
            )}
            <div className="space-y-3 text-sm">
              <div>
                <label className="block text-xs font-semibold mb-1">Product / Flavour</label>
                <select
                  value={productId}
                  onChange={(e) => handleProductChange(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                >
                  {products
                    .filter((p) => p.is_active)
                    .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.category_name} – {p.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-semibold mb-1">Units Purchased</label>
                  <input
                    type="number"
                    step="0.5"
                    min="0.1"
                    value={packetsPurchased}
                    onChange={(e) => setPacketsPurchased(e.target.value)}
                    className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold mb-1">Purchase Unit</label>
                  <input
                    type="text"
                    value={purchaseUnit}
                    onChange={(e) => setPurchaseUnit(e.target.value)}
                    className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold mb-1">Scoops / Unit</label>
                  <input
                    type="number"
                    step="0.5"
                    min="1"
                    value={scoopsPerPacket}
                    onChange={(e) => setScoopsPerPacket(e.target.value)}
                    className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold mb-1">VAT Treatment</label>
                  <select
                    value={vatTreatment}
                    onChange={(e) => setVatTreatment(e.target.value as VatTreatment)}
                    className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                  >
                    <option value="EXCLUSIVE">VAT-Exclusive (+16% VAT)</option>
                    <option value="INCLUSIVE">VAT-Inclusive (16% Included)</option>
                    <option value="EXEMPT">VAT-Exempt / Non-VAT (0%)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-semibold mb-1">
                    {vatTreatment === 'EXCLUSIVE'
                      ? 'Subtotal Before VAT (KSh)'
                      : vatTreatment === 'INCLUSIVE'
                      ? 'Invoice Total incl. VAT (KSh)'
                      : 'Total Cost (KSh, No VAT)'}
                  </label>
                  <input
                    type="number"
                    min="0"
                    value={enteredAmount}
                    onChange={(e) => setEnteredAmount(e.target.value)}
                    placeholder="e.g. 1000"
                    className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                  />
                </div>
              </div>

              <div className="rounded-xl bg-kilifi-cream-warm p-3 text-xs space-y-1">
                <div className="flex justify-between">
                  <span>Subtotal (excl. VAT):</span>
                  <strong>KSh {calcSubtotal.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong>
                </div>
                <div className="flex justify-between">
                  <span>VAT ({vatTreatment === 'EXEMPT' ? '0%' : '16%'}):</span>
                  <strong>KSh {calcVat.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong>
                </div>
                <div className="flex justify-between border-t border-kilifi-cream-border pt-1">
                  <span>Total Cost (incl. VAT):</span>
                  <strong className="text-kilifi-chocolate">KSh {calcTotalCost.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong>
                </div>
                <div className="flex justify-between">
                  <span>Total Equivalent Scoops:</span>
                  <strong className="text-emerald-700 text-sm">{eqScoops} scoops</strong>
                </div>
                <div className="flex justify-between">
                  <span>Calculated Cost per Scoop:</span>
                  <strong className="text-kilifi-pink">KSh {costPerScoop.toFixed(2)}</strong>
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold mb-1">Purchase Date</label>
                <input
                  type="date"
                  value={purchaseDate}
                  onChange={(e) => setPurchaseDate(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>

              {editingPurchaseId && (
                <div>
                  <label className="block text-xs font-semibold mb-1 text-amber-900">
                    Reason for Edit (Required for Audit Trail)
                  </label>
                  <input
                    type="text"
                    value={editReason}
                    onChange={(e) => setEditReason(e.target.value)}
                    placeholder="e.g. Corrected supplier invoice packet count"
                    className="w-full rounded-xl border border-amber-300 bg-amber-50/40 px-3 py-2"
                  />
                </div>
              )}

              <div>
                <label className="block text-xs font-semibold mb-1">Supplier (Optional)</label>
                <select
                  value={supplierId}
                  onChange={(e) => setSupplierId(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                >
                  <option value="">None / Direct</option>
                  {suppliers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-semibold mb-1">Notes (Optional)</label>
                <input
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={() => setShowPurchaseModal(false)}
                disabled={submitting}
                className="px-4 py-2 text-sm disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                onClick={handleSavePurchase}
                disabled={submitting}
                className="rounded-xl bg-kilifi-pink px-4 py-2 text-sm font-semibold text-white hover:bg-kilifi-pink-dark disabled:opacity-50"
              >
                {submitting ? 'Saving...' : 'Save Purchase'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Add Supplier Modal */}
      {showSupplierModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-3xl bg-white p-6 shadow-2xl space-y-4">
            <h3 className="font-bold text-lg">Register Supplier</h3>
            <div className="space-y-3 text-sm">
              <input
                value={supName}
                onChange={(e) => setSupName(e.target.value)}
                placeholder="Supplier Name"
                className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
              />
              <input
                value={supContact}
                onChange={(e) => setSupContact(e.target.value)}
                placeholder="Contact Person"
                className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
              />
              <input
                value={supPhone}
                onChange={(e) => setSupPhone(e.target.value)}
                placeholder="Phone"
                className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button onClick={() => setShowSupplierModal(false)} className="px-4 py-2 text-sm">
                Cancel
              </button>
              <button
                onClick={handleCreateSupplier}
                className="rounded-xl bg-kilifi-pink px-4 py-2 text-sm font-semibold text-white"
              >
                Save Supplier
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Admin Delete / Reverse Purchase Confirmation Modal */}
      {deletePurchaseTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-3xl bg-white p-6 shadow-2xl space-y-4">
            <h3 className="font-bold text-lg text-red-700">Delete &amp; Reverse Purchase</h3>
            <div className="rounded-xl bg-kilifi-cream-warm border border-kilifi-cream-border p-3 text-xs space-y-1">
              <div>
                <strong>Product:</strong> {deletePurchaseTarget.product_name}
              </div>
              <div>
                <strong>Supplier:</strong> {deletePurchaseTarget.supplier_name || 'N/A'}
              </div>
              <div>
                <strong>Date:</strong>{' '}
                {new Date(deletePurchaseTarget.purchase_date).toLocaleDateString()}
              </div>
              <div>
                <strong>Amount:</strong> KSh{' '}
                {Number(deletePurchaseTarget.total_cost || 0).toLocaleString()}
              </div>
              <div className="text-red-700 font-semibold">
                Stock Reversal: -{deletePurchaseTarget.total_scoops_received}{' '}
                {deletePurchaseTarget.consumption_unit}(s)
              </div>
            </div>
            <p className="text-xs text-kilifi-chocolate-soft">
              Deleting this purchase reverses the stock it added and voids the record while preserving the audit trail. If stock has already been sold and cannot be safely reversed, deletion will be blocked.
            </p>
            {deletePurchaseError && (
              <div className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
                {deletePurchaseError}
              </div>
            )}
            <div className="space-y-1">
              <label className="block text-xs font-semibold">Deletion Reason (Required)</label>
              <input
                type="text"
                value={deletePurchaseReason}
                onChange={(e) => setDeletePurchaseReason(e.target.value)}
                placeholder="e.g. Duplicate entry or cancelled supplier invoice"
                className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2 text-sm"
              />
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={deletingPurchase}
                onClick={() => setDeletePurchaseTarget(null)}
                className="px-4 py-2 text-sm text-kilifi-chocolate-soft"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deletingPurchase || deletePurchaseReason.trim().length < 3}
                onClick={handleDeletePurchase}
                className="rounded-xl bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-700 disabled:opacity-50"
              >
                {deletingPurchase ? 'Reversing...' : 'Confirm Delete'}
              </button>
            </div>
          </div>
        </div>
      )}

      {invoiceDraft && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-6xl max-h-[90vh] overflow-y-auto rounded-3xl bg-white p-6 shadow-2xl space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <div className="flex items-center gap-2">
                  <h3 className="font-bold text-lg text-kilifi-chocolate">
                    Supplier Invoice Draft — #{invoiceDraft.invoiceNumber}
                  </h3>
                  <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-bold text-amber-900">
                    UNSUBMITTED DRAFT (Not Saved • Stock Unchanged)
                  </span>
                </div>
                <p className="text-xs text-kilifi-chocolate-soft mt-0.5">
                  Supplier: <strong>{invoiceDraft.supplierName}</strong>{' '}
                  {invoiceDraft.supplierFound ? '(Existing)' : '(Not found in supplier list)'} • Date:{' '}
                  {invoiceDraft.purchaseDate} • Due: {invoiceDraft.dueDate} • VAT: 16% {invoiceDraft.vatTreatment}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setInvoiceDraft(null)}
                disabled={invoiceSubmitting}
                className="text-xs font-semibold text-kilifi-chocolate-soft hover:text-kilifi-chocolate"
              >
                Close
              </button>
            </div>

            {invoiceDraft.questionableConversionCount > 0 ? (
              <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                <strong>Conversion Rate Warning:</strong> {invoiceDraft.questionableConversionCount} product(s)
                currently have <code>scoops_per_packet = 1</code> in the catalogue. Existing rates are preserved
                without automatic changes — verify scoops per 4L tub before submitting.
              </div>
            ) : (
              <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900">
                <strong>Confirmed Conversion Rate:</strong> 23 scoops per 4-litre packet applied from catalogue across
                all {invoiceDraft.totals.lineCount} matched products.
              </div>
            )}

            {invoiceSubmitError && (
              <div className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                {invoiceSubmitError}
              </div>
            )}

            <div className="overflow-x-auto rounded-xl border border-kilifi-cream-border">
              <table className="w-full text-left text-xs">
                <thead className="bg-kilifi-cream-warm text-kilifi-chocolate-soft">
                  <tr>
                    <th className="px-2.5 py-2">Date</th>
                    <th className="px-2.5 py-2">Product / Flavour</th>
                    <th className="px-2.5 py-2 text-right">Packets</th>
                    <th className="px-2.5 py-2 text-right">Scoops / Packet</th>
                    <th className="px-2.5 py-2 text-right">Total Scoops</th>
                    <th className="px-2.5 py-2 text-right">Subtotal (excl. VAT)</th>
                    <th className="px-2.5 py-2 text-right">VAT (16%)</th>
                    <th className="px-2.5 py-2 text-right">Total Cost</th>
                    <th className="px-2.5 py-2 text-right">Cost / Scoop</th>
                    <th className="px-2.5 py-2">Supplier</th>
                    <th className="px-2.5 py-2 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {invoiceDraft.lines.map((l, idx) => {
                    const isEditing = editingDraftLineId === l.clientPurchaseId;
                    const isSubmitted = Boolean(invoiceSubmittedIds[l.clientPurchaseId]);
                    return (
                      <tr key={`${l.lineNumber}-${l.clientPurchaseId}`} className="hover:bg-kilifi-cream-warm/40">
                        <td className="px-2.5 py-2 whitespace-nowrap text-kilifi-chocolate-soft">
                          <div>{new Date(l.purchaseDate).toLocaleDateString()}</div>
                          <div className="text-[10px] font-semibold text-amber-700">
                            {isSubmitted ? 'SAVED' : `Draft #${idx + 1} (Inv #${l.lineNumber})`}
                          </div>
                        </td>
                        <td className="px-2.5 py-2">
                          <div className="font-semibold text-kilifi-chocolate">
                            {l.productName}{' '}
                            <span className="font-normal text-kilifi-chocolate-soft">({l.categoryName})</span>
                          </div>
                          <div className="text-[10px] text-kilifi-chocolate-soft">{l.invoiceDescription}</div>
                          {l.discrepancyNote && (
                            <div className="text-[10px] text-amber-800 font-medium">{l.discrepancyNote}</div>
                          )}
                        </td>
                        <td className="px-2.5 py-2 text-right whitespace-nowrap">
                          {isEditing ? (
                            <input
                              type="number"
                              step="0.5"
                              min="0.1"
                              value={draftLinePackets}
                              onChange={(e) => setDraftLinePackets(e.target.value)}
                              className="w-16 rounded border border-kilifi-cream-border px-1.5 py-1 text-right"
                            />
                          ) : (
                            `${l.packetsPurchased} ${l.purchaseUnit}(s)`
                          )}
                        </td>
                        <td className="px-2.5 py-2 text-right whitespace-nowrap">
                          {isEditing ? (
                            <input
                              type="number"
                              step="0.5"
                              min="1"
                              value={draftLineScoops}
                              onChange={(e) => setDraftLineScoops(e.target.value)}
                              className="w-16 rounded border border-kilifi-cream-border px-1.5 py-1 text-right"
                            />
                          ) : (
                            <div>
                              <span>{l.scoopsPerPacket}</span>
                              {l.conversionQuestionable ? (
                                <div className="text-[10px] font-semibold text-amber-700">
                                  VERIFY (1/tub)
                                </div>
                              ) : (
                                <div className="text-[10px] text-emerald-700">
                                  {l.scoopsPerPacket} scoops/pkt
                                </div>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="px-2.5 py-2 text-right font-semibold text-emerald-700">
                          {l.totalEquivalentScoops}
                        </td>
                        <td className="px-2.5 py-2 text-right whitespace-nowrap">
                          {isEditing ? (
                            <input
                              type="number"
                              min="0"
                              step="0.01"
                              value={draftLineSubtotal}
                              onChange={(e) => setDraftLineSubtotal(e.target.value)}
                              className="w-24 rounded border border-kilifi-cream-border px-1.5 py-1 text-right"
                            />
                          ) : (
                            `KSh ${l.subtotal.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                          )}
                        </td>
                        <td className="px-2.5 py-2 text-right whitespace-nowrap">
                          KSh {l.vatAmount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </td>
                        <td className="px-2.5 py-2 text-right font-semibold whitespace-nowrap">
                          KSh {l.totalCost.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </td>
                        <td className="px-2.5 py-2 text-right font-semibold text-kilifi-pink whitespace-nowrap">
                          KSh {l.costPerScoop.toFixed(2)}
                        </td>
                        <td className="px-2.5 py-2 whitespace-nowrap">{l.supplierName}</td>
                        <td className="px-2.5 py-2 text-right whitespace-nowrap">
                          {!isSubmitted && !invoiceSubmitting && (
                            <div className="inline-flex items-center gap-1">
                              {isEditing ? (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const pkt = Number(draftLinePackets);
                                      const scp = Number(draftLineScoops);
                                      const sub = Number(draftLineSubtotal);
                                      if (pkt > 0 && scp > 0 && sub >= 0) {
                                        setInvoiceDraft((prev) =>
                                          prev
                                            ? updateInvoiceDraftLine(prev, l.clientPurchaseId, {
                                                packetsPurchased: pkt,
                                                scoopsPerPacket: scp,
                                                subtotal: sub,
                                              })
                                            : prev
                                        );
                                        setEditingDraftLineId(null);
                                      }
                                    }}
                                    className="rounded border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-800"
                                  >
                                    Apply
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setEditingDraftLineId(null)}
                                    className="rounded border border-kilifi-cream-border px-2 py-0.5 text-[11px]"
                                  >
                                    Cancel
                                  </button>
                                </>
                              ) : (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingDraftLineId(l.clientPurchaseId);
                                      setDraftLinePackets(String(l.packetsPurchased));
                                      setDraftLineScoops(String(l.scoopsPerPacket));
                                      setDraftLineSubtotal(String(l.subtotal));
                                    }}
                                    className="inline-flex items-center gap-1 rounded border border-kilifi-cream-border px-2 py-0.5 text-[11px] font-semibold hover:bg-kilifi-cream-warm"
                                  >
                                    <Pencil className="h-3 w-3" /> Edit
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setInvoiceDraft((prev) =>
                                        prev ? removeInvoiceDraftLine(prev, l.clientPurchaseId) : prev
                                      )
                                    }
                                    className="inline-flex items-center gap-1 rounded border border-red-200 bg-red-50 px-2 py-0.5 text-[11px] font-semibold text-red-700 hover:bg-red-100"
                                  >
                                    <Trash2 className="h-3 w-3" /> Remove
                                  </button>
                                </>
                              )}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="rounded-xl bg-kilifi-cream-warm p-3.5 text-xs space-y-1.5">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <div>
                  <span className="text-kilifi-chocolate-soft">Provisional Draft Subtotal (excl. VAT):</span>{' '}
                  <strong>
                    KSh{' '}
                    {invoiceDraft.totals.subtotalExclVat.toLocaleString(undefined, {
                      minimumFractionDigits: 2,
                      maximumFractionDigits: 2,
                    })}
                  </strong>
                </div>
                <div>
                  <span className="text-kilifi-chocolate-soft">Provisional VAT (16%):</span>{' '}
                  <strong>
                    KSh{' '}
                    {invoiceDraft.totals.vatAmount.toLocaleString(undefined, {
                      minimumFractionDigits: 2,
                      maximumFractionDigits: 2,
                    })}
                  </strong>
                </div>
                <div>
                  <span className="text-kilifi-chocolate-soft">Provisional Draft Total (incl. VAT):</span>{' '}
                  <strong className="text-kilifi-chocolate">
                    KSh{' '}
                    {invoiceDraft.totals.totalCostInclVat.toLocaleString(undefined, {
                      minimumFractionDigits: 2,
                      maximumFractionDigits: 2,
                    })}
                  </strong>
                </div>
              </div>
              <div className="flex flex-wrap justify-between gap-2 text-kilifi-chocolate-soft border-t border-kilifi-cream-border pt-1.5">
                <span>
                  Supplier Printed Invoice Total: <strong>KSh {invoiceDraft.totals.printedInvoiceGross.toLocaleString(undefined, { minimumFractionDigits: 2 })}</strong>{' '}
                  (Net KSh {invoiceDraft.totals.printedInvoiceNet.toLocaleString(undefined, { minimumFractionDigits: 2 })} + VAT KSh {invoiceDraft.totals.printedInvoiceVat.toLocaleString(undefined, { minimumFractionDigits: 2 })})
                </span>
                <span>
                  Draft Lines: <strong>{invoiceDraft.totals.lineCount}</strong> • Packets:{' '}
                  <strong>{invoiceDraft.totals.totalPackets}</strong> • Total Equivalent Scoops:{' '}
                  <strong>{invoiceDraft.totals.totalEquivalentScoops}</strong>
                </span>
              </div>
              <div className="text-kilifi-chocolate-soft">
                Excluded ({invoiceDraft.excludedItems.length}): Lemon Choc Sorbet (Unmatched), Blackish (Unmatched),
                Invoice Rounding (KSh 0.84)
              </div>
            </div>

            <label className="flex items-center gap-2 text-xs font-medium text-kilifi-chocolate">
              <input
                type="checkbox"
                checked={invoiceConfirmed}
                onChange={(e) => setInvoiceConfirmed(e.target.checked)}
              />
              I have reviewed the {invoiceDraft.totals.lineCount} draft lines, conversion rates, and discrepancies, and
              confirm submission.
            </label>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={invoiceSubmitting}
                onClick={() => setInvoiceDraft(null)}
                className="px-4 py-2 text-sm text-kilifi-chocolate-soft"
              >
                Close Draft
              </button>
              <button
                type="button"
                disabled={
                  !isOnline ||
                  !invoiceConfirmed ||
                  invoiceSubmitting ||
                  invoiceDraft.lines.length === 0 ||
                  invoiceDraft.unmatchedProductCount > 0
                }
                onClick={handleSubmitInvoiceDraft}
                className="rounded-xl bg-kilifi-pink px-4 py-2 text-sm font-semibold text-white hover:bg-kilifi-pink-dark disabled:opacity-50"
              >
                {invoiceSubmitting
                  ? 'Submitting...'
                  : `Submit ${invoiceDraft.totals.lineCount} Matched Purchases`}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
