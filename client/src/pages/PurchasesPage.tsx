import { useEffect, useState } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { Plus, Truck } from 'lucide-react';
import { apiRequest } from '../api/client';
import { useSync } from '../context/SyncContext';

export function PurchasesPage() {
  const { products, refreshCatalog } = useSync();
  const [suppliers, setSuppliers] = useState<any[]>([]);
  const [purchases, setPurchases] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [successMessage, setSuccessMessage] = useState('');

  // Product Packet-to-Scoop purchase form
  const [showPurchaseModal, setShowPurchaseModal] = useState(false);
  const [productId, setProductId] = useState('');
  const [supplierId, setSupplierId] = useState('');
  const [packetsPurchased, setPacketsPurchased] = useState('1');
  const [scoopsPerPacket, setScoopsPerPacket] = useState('23');
  const [totalCost, setTotalCost] = useState('');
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
    const first = products[0];
    setProductId(first?.id || '');
    setScoopsPerPacket(String(first?.scoops_per_packet || 1));
    setSupplierId('');
    setPacketsPurchased('1');
    setTotalCost('');
    setNotes('');
    setClientPurchaseId(uuidv4());
    setShowPurchaseModal(true);
  };

  const handleProductChange = (id: string) => {
    setProductId(id);
    const prod = products.find((p) => p.id === id);
    if (prod) {
      setScoopsPerPacket(String(prod.scoops_per_packet || 1));
    }
  };

  const eqScoops = Math.round(Number(packetsPurchased || 0) * Number(scoopsPerPacket || 0));
  const costPerScoop = eqScoops > 0 && Number(totalCost) > 0 ? Number(totalCost) / eqScoops : 0;

  const handleSavePurchase = async () => {
    if (submitting) return;
    setError('');
    setModalError('');
    setSuccessMessage('');

    const pkt = Number(packetsPurchased);
    const rate = Number(scoopsPerPacket);
    const cost = totalCost.trim() === '' ? 0 : Number(totalCost);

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
    if (!Number.isFinite(cost) || cost < 0) {
      setModalError('Total purchase cost must be 0 or greater.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await apiRequest<{ purchase: any }>('/purchases/product-stock', {
        method: 'POST',
        body: JSON.stringify({
          productId,
          supplierId: supplierId || null,
          packetsPurchased: pkt,
          scoopsPerPacket: rate,
          totalCost: cost,
          purchaseDate: purchaseDate ? new Date(purchaseDate).toISOString() : undefined,
          notes: notes || undefined,
          clientPurchaseId: clientPurchaseId || undefined,
        }),
      });
      const prodName = products.find((p) => p.id === productId)?.name || 'Product';
      setShowPurchaseModal(false);
      setSuccessMessage(
        `Saved purchase: ${pkt} packets (${res.purchase?.total_scoops_received ?? Math.round(pkt * rate)} scoops) added to ${prodName}.`
      );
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
              <th className="px-4 py-3">Total Scoops Added</th>
              <th className="px-4 py-3">Total Cost</th>
              <th className="px-4 py-3">Cost / Scoop</th>
              <th className="px-4 py-3">Supplier</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-kilifi-cream-border text-xs">
            {loading ? (
              <tr>
                <td colSpan={8} className="px-4 py-8 text-center text-kilifi-chocolate-soft">
                  Loading purchase history...
                </td>
              </tr>
            ) : purchases.length === 0 ? (
              <tr>
                <td colSpan={8} className="px-4 py-8 text-center text-kilifi-chocolate-soft">
                  No stock purchases recorded yet.
                </td>
              </tr>
            ) : (
              purchases.map((p) => (
                <tr key={p.id} className="hover:bg-kilifi-cream-warm/40">
                  <td className="px-4 py-3">{new Date(p.purchase_date).toLocaleDateString()}</td>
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
                  <td className="px-4 py-3 font-semibold">KSh {p.total_cost.toLocaleString()}</td>
                  <td className="px-4 py-3 font-semibold text-kilifi-pink">
                    KSh {p.cost_per_scoop.toFixed(2)}
                  </td>
                  <td className="px-4 py-3">{p.supplier_name || '—'}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Record Packet-to-Scoop Purchase Modal */}
      {showPurchaseModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-lg rounded-3xl bg-white p-6 shadow-2xl space-y-4">
            <h3 className="font-bold text-lg text-kilifi-chocolate">
              Record Stock Purchase (Packet → Scoop)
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
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold mb-1">Packets Purchased</label>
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
                  <label className="block text-xs font-semibold mb-1">Scoops per Packet</label>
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

              <div className="rounded-xl bg-kilifi-cream-warm p-3 text-xs space-y-1">
                <div className="flex justify-between">
                  <span>Total Equivalent Scoops:</span>
                  <strong className="text-emerald-700 text-sm">{eqScoops} scoops</strong>
                </div>
                <div className="flex justify-between">
                  <span>Calculated Cost per Scoop:</span>
                  <strong className="text-kilifi-pink">KSh {costPerScoop.toFixed(2)}</strong>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold mb-1">Total Purchase Cost (KSh)</label>
                  <input
                    type="number"
                    min="0"
                    value={totalCost}
                    onChange={(e) => setTotalCost(e.target.value)}
                    placeholder="e.g. 3220"
                    className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                  />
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
              </div>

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
