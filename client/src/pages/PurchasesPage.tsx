import { useEffect, useState } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { Pencil, Plus, Truck } from 'lucide-react';
import { apiRequest } from '../api/client';
import { useSync } from '../context/SyncContext';

type VatTreatment = 'EXCLUSIVE' | 'INCLUSIVE' | 'EXEMPT';

export function PurchasesPage() {
  const { products, refreshCatalog } = useSync();
  const [suppliers, setSuppliers] = useState<any[]>([]);
  const [purchases, setPurchases] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [successMessage, setSuccessMessage] = useState('');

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

  const loadData = async () => {
    setLoading(true);
    try {
      const [supRes, purRes] = await Promise.all([
        apiRequest<{ suppliers: any[] }>('/purchases/suppliers'),
        apiRequest<{ purchases: any[] }>('/purchases/product-stock'),
      ]);
      setSuppliers(supRes.suppliers);
      setPurchases(purRes.purchases);
    } catch (err: any) {
      setError(err?.message || 'Failed to load purchasing data');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, []);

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

      const prodName = products.find((p) => p.id === productId)?.name || 'Product';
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
        <div className="flex gap-2">
          <button
            onClick={() => setShowSupplierModal(true)}
            className="inline-flex items-center gap-1.5 rounded-xl border border-kilifi-cream-border bg-white px-3.5 py-2 text-sm font-medium hover:bg-kilifi-cream-warm"
          >
            <Truck className="h-4 w-4" /> Add Supplier
          </button>
          <button
            onClick={openPurchaseModal}
            className="inline-flex items-center gap-1.5 rounded-xl bg-kilifi-pink px-4 py-2 text-sm font-semibold text-white hover:bg-kilifi-pink-dark"
          >
            <Plus className="h-4 w-4" /> Record Stock Purchase
          </button>
        </div>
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
            ) : purchases.length === 0 ? (
              <tr>
                <td colSpan={11} className="px-4 py-8 text-center text-kilifi-chocolate-soft">
                  No stock purchases recorded yet.
                </td>
              </tr>
            ) : (
              purchases.map((p) => (
                <tr key={p.id} className="hover:bg-kilifi-cream-warm/40">
                  <td className="px-4 py-3">
                    <div>{new Date(p.purchase_date).toLocaleDateString()}</div>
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
                    <button
                      onClick={() => openEditPurchaseModal(p)}
                      className="inline-flex items-center gap-1 rounded-lg border border-kilifi-cream-border px-2.5 py-1 text-[11px] font-semibold text-kilifi-chocolate hover:bg-kilifi-cream-warm"
                    >
                      <Pencil className="h-3 w-3" /> Edit
                    </button>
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
                  {products.map((p) => (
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
    </div>
  );
}
