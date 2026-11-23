import { useEffect, useState } from 'react';
import { PackageCheck, Plus, Truck } from 'lucide-react';
import { apiRequest } from '../api/client';

export function PurchasesPage() {
  const [suppliers, setSuppliers] = useState<any[]>([]);
  const [orders, setOrders] = useState<any[]>([]);
  const [ingredients, setIngredients] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [showSupplierModal, setShowSupplierModal] = useState(false);
  const [supName, setSupName] = useState('');
  const [supContact, setSupContact] = useState('');
  const [supPhone, setSupPhone] = useState('');

  const [showPoModal, setShowPoModal] = useState(false);
  const [poSupplierId, setPoSupplierId] = useState('');
  const [poNotes, setPoNotes] = useState('');
  const [poItems, setPoItems] = useState<Array<{ ingredientId: string; orderedQty: string; unitCost: string }>>([]);

  const [receiveOrder, setReceiveOrder] = useState<any | null>(null);
  const [receiveRef, setReceiveRef] = useState('');
  const [receiveQtys, setReceiveQtys] = useState<Record<string, string>>({});

  const loadData = async () => {
    setLoading(true);
    try {
      const [supRes, ordRes, ingRes] = await Promise.all([
        apiRequest<{ suppliers: any[] }>('/purchases/suppliers'),
        apiRequest<{ orders: any[] }>('/purchases/orders'),
        apiRequest<{ ingredients: any[] }>('/ingredients'),
      ]);
      setSuppliers(supRes.suppliers);
      setOrders(ordRes.orders);
      setIngredients(ingRes.ingredients);
    } catch (err: any) {
      setError(err?.message || 'Failed to load purchasing data');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, []);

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

  const handleCreatePo = async () => {
    setError('');
    try {
      await apiRequest('/purchases/orders', {
        method: 'POST',
        body: JSON.stringify({
          supplierId: poSupplierId || suppliers[0]?.id,
          notes: poNotes || null,
          items: poItems.map((i) => ({
            ingredientId: i.ingredientId,
            orderedQty: Number(i.orderedQty),
            unitCost: Number(i.unitCost),
          })),
        }),
      });
      setShowPoModal(false);
      await loadData();
    } catch (err: any) {
      setError(err?.message || 'Failed to create purchase order');
    }
  };

  const handleReceive = async () => {
    if (!receiveOrder) return;
    setError('');
    try {
      const items = receiveOrder.items
        .map((it: any) => ({
          purchaseOrderItemId: it.id,
          receivedQty: Number(receiveQtys[it.id] || 0),
          unitCost: it.unit_cost,
        }))
        .filter((i: any) => i.receivedQty > 0);

      await apiRequest(`/purchases/orders/${receiveOrder.id}/receive`, {
        method: 'POST',
        body: JSON.stringify({ receiptReference: receiveRef, items }),
      });
      setReceiveOrder(null);
      setReceiveRef('');
      await loadData();
    } catch (err: any) {
      setError(err?.message || 'Failed to receive goods');
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-2xl font-bold text-kilifi-chocolate">
            Suppliers & Purchase Orders
          </h2>
          <p className="text-xs text-kilifi-chocolate-soft">
            Stock increases only when goods are physically received against a Purchase Order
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
            onClick={() => {
              setPoSupplierId(suppliers[0]?.id || '');
              setPoItems(
                ingredients[0]
                  ? [
                      {
                        ingredientId: ingredients[0].id,
                        orderedQty: '1',
                        unitCost: String(ingredients[0].purchase_cost),
                      },
                    ]
                  : []
              );
              setShowPoModal(true);
            }}
            className="inline-flex items-center gap-1.5 rounded-xl bg-kilifi-pink px-4 py-2 text-sm font-semibold text-white hover:bg-kilifi-pink-dark"
          >
            <Plus className="h-4 w-4" /> New Purchase Order
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-xl bg-red-50 border border-red-200 px-4 py-2.5 text-sm text-red-700">
          {error}
        </div>
      )}

      <div className="rounded-2xl border border-kilifi-cream-border bg-white shadow-sm overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-kilifi-cream-border bg-kilifi-cream-warm text-xs uppercase text-kilifi-chocolate-soft">
            <tr>
              <th className="px-4 py-3">PO #</th>
              <th className="px-4 py-3">Supplier</th>
              <th className="px-4 py-3">Items</th>
              <th className="px-4 py-3">Est. Total</th>
              <th className="px-4 py-3">Status</th>
              <th className="px-4 py-3 text-right">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-kilifi-cream-border">
            {loading ? (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-kilifi-chocolate-soft">
                  Loading purchase orders...
                </td>
              </tr>
            ) : orders.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-kilifi-chocolate-soft">
                  No purchase orders yet.
                </td>
              </tr>
            ) : (
              orders.map((o) => (
                <tr key={o.id} className="hover:bg-kilifi-cream-warm/40">
                  <td className="px-4 py-3 font-mono text-xs font-bold">{o.po_number}</td>
                  <td className="px-4 py-3 text-xs">{o.supplier_name}</td>
                  <td className="px-4 py-3 text-xs">
                    {o.items.map((it: any) => (
                      <div key={it.id}>
                        {it.ingredient_name}: {it.received_qty}/{it.ordered_qty} {it.purchase_unit}
                      </div>
                    ))}
                  </td>
                  <td className="px-4 py-3 font-semibold">
                    KSh {o.total_estimated_cost.toLocaleString()}
                  </td>
                  <td className="px-4 py-3 text-xs">
                    <span className="rounded-full bg-kilifi-pink-light px-2.5 py-0.5 font-semibold text-kilifi-pink">
                      {o.status}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-right">
                    {(o.status === 'ORDERED' || o.status === 'PARTIALLY_RECEIVED') && (
                      <button
                        onClick={() => {
                          const map: Record<string, string> = {};
                          for (const it of o.items) {
                            map[it.id] = String(Math.max(0, it.ordered_qty - it.received_qty));
                          }
                          setReceiveQtys(map);
                          setReceiveOrder(o);
                        }}
                        className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1 text-xs font-semibold text-white hover:bg-emerald-700"
                      >
                        <PackageCheck className="h-3.5 w-3.5" /> Receive Goods
                      </button>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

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

      {/* Create PO Modal */}
      {showPoModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-xl rounded-3xl bg-white p-6 shadow-2xl space-y-4">
            <h3 className="font-bold text-lg">Create Purchase Order</h3>
            <div className="space-y-3 text-sm">
              <select
                value={poSupplierId}
                onChange={(e) => setPoSupplierId(e.target.value)}
                className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
              >
                {suppliers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
              <input
                value={poNotes}
                onChange={(e) => setPoNotes(e.target.value)}
                placeholder="Notes (optional)"
                className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
              />
              {poItems.map((it, idx) => (
                <div key={idx} className="grid grid-cols-12 gap-2">
                  <select
                    value={it.ingredientId}
                    onChange={(e) => {
                      const next = [...poItems];
                      next[idx].ingredientId = e.target.value;
                      setPoItems(next);
                    }}
                    className="col-span-6 rounded-xl border px-2 py-2 text-xs"
                  >
                    {ingredients.map((i) => (
                      <option key={i.id} value={i.id}>
                        {i.name} ({i.purchase_unit})
                      </option>
                    ))}
                  </select>
                  <input
                    type="number"
                    value={it.orderedQty}
                    onChange={(e) => {
                      const next = [...poItems];
                      next[idx].orderedQty = e.target.value;
                      setPoItems(next);
                    }}
                    placeholder="Qty"
                    className="col-span-3 rounded-xl border px-2 py-2 text-xs"
                  />
                  <input
                    type="number"
                    value={it.unitCost}
                    onChange={(e) => {
                      const next = [...poItems];
                      next[idx].unitCost = e.target.value;
                      setPoItems(next);
                    }}
                    placeholder="Cost"
                    className="col-span-3 rounded-xl border px-2 py-2 text-xs"
                  />
                </div>
              ))}
              <button
                type="button"
                onClick={() =>
                  ingredients[0] &&
                  setPoItems([
                    ...poItems,
                    {
                      ingredientId: ingredients[0].id,
                      orderedQty: '1',
                      unitCost: String(ingredients[0].purchase_cost),
                    },
                  ])
                }
                className="text-xs font-semibold text-kilifi-pink hover:underline"
              >
                + Add Line Item
              </button>
            </div>
            <div className="flex justify-end gap-2">
              <button onClick={() => setShowPoModal(false)} className="px-4 py-2 text-sm">
                Cancel
              </button>
              <button
                onClick={handleCreatePo}
                className="rounded-xl bg-kilifi-pink px-4 py-2 text-sm font-semibold text-white"
              >
                Create PO
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Receive Goods Modal */}
      {receiveOrder && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-lg rounded-3xl bg-white p-6 shadow-2xl space-y-4">
            <h3 className="font-bold text-lg">Receive Goods: {receiveOrder.po_number}</h3>
            <input
              value={receiveRef}
              onChange={(e) => setReceiveRef(e.target.value)}
              placeholder="Delivery Note / GRN Reference"
              className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2 text-sm"
            />
            <div className="space-y-2 text-xs">
              {receiveOrder.items.map((it: any) => (
                <div key={it.id} className="flex items-center justify-between gap-2">
                  <span>
                    {it.ingredient_name} ({it.purchase_unit})
                  </span>
                  <input
                    type="number"
                    step="0.01"
                    value={receiveQtys[it.id] || ''}
                    onChange={(e) => setReceiveQtys({ ...receiveQtys, [it.id]: e.target.value })}
                    className="w-28 rounded-lg border px-2 py-1 text-right"
                  />
                </div>
              ))}
            </div>
            <div className="flex justify-end gap-2">
              <button onClick={() => setReceiveOrder(null)} className="px-4 py-2 text-sm">
                Cancel
              </button>
              <button
                onClick={handleReceive}
                className="rounded-xl bg-emerald-600 px-4 py-2 text-sm font-semibold text-white"
              >
                Confirm Goods Received
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
