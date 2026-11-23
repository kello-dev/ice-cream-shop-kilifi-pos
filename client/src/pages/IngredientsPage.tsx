import { useEffect, useState } from 'react';
import { AlertTriangle, History, Plus, Sliders, Trash2 } from 'lucide-react';
import { apiRequest } from '../api/client';

export function IngredientsPage() {
  const [ingredients, setIngredients] = useState<any[]>([]);
  const [suppliers, setSuppliers] = useState<any[]>([]);
  const [movements, setMovements] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [showCreate, setShowCreate] = useState(false);
  const [showMovements, setShowMovements] = useState(false);
  const [wastageTarget, setWastageTarget] = useState<any | null>(null);
  const [adjustTarget, setAdjustTarget] = useState<any | null>(null);

  // Create form
  const [sku, setSku] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState('Dairy');
  const [supplierId, setSupplierId] = useState('');
  const [purchaseUnit, setPurchaseUnit] = useState('kg');
  const [consumptionUnit, setConsumptionUnit] = useState('g');
  const [packSize, setPackSize] = useState('1');
  const [conversionFactor, setConversionFactor] = useState('1000');
  const [purchaseCost, setPurchaseCost] = useState('0');
  const [currentStock, setCurrentStock] = useState('0');
  const [reorderLevel, setReorderLevel] = useState('100');
  const [expiryDate, setExpiryDate] = useState('');

  // Wastage / Adjust forms
  const [wastageType, setWastageType] = useState('WASTAGE_SPOILED');
  const [wastageQty, setWastageQty] = useState('');
  const [wastageReason, setWastageReason] = useState('');

  const [adjustQty, setAdjustQty] = useState('');
  const [adjustReason, setAdjustReason] = useState('');

  const loadData = async () => {
    setLoading(true);
    try {
      const [ingRes, supRes] = await Promise.all([
        apiRequest<{ ingredients: any[] }>('/ingredients'),
        apiRequest<{ suppliers: any[] }>('/purchases/suppliers').catch(() => ({ suppliers: [] })),
      ]);
      setIngredients(ingRes.ingredients);
      setSuppliers(supRes.suppliers);
    } catch (err: any) {
      setError(err?.message || 'Failed to load ingredients');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, []);

  const loadMovements = async () => {
    try {
      const res = await apiRequest<{ movements: any[] }>('/ingredients/movements');
      setMovements(res.movements);
      setShowMovements(true);
    } catch (err: any) {
      setError(err?.message || 'Failed to load movements');
    }
  };

  const handleCreate = async () => {
    setError('');
    try {
      await apiRequest('/ingredients', {
        method: 'POST',
        body: JSON.stringify({
          sku,
          name,
          description: description || null,
          category,
          supplier_id: supplierId || null,
          purchase_unit: purchaseUnit,
          consumption_unit: consumptionUnit,
          pack_size: Number(packSize || 1),
          conversion_factor: conversionFactor ? Number(conversionFactor) : undefined,
          purchase_cost: Number(purchaseCost || 0),
          current_stock: Number(currentStock || 0),
          reorder_level: Number(reorderLevel || 0),
          expiry_date: expiryDate || null,
        }),
      });
      setShowCreate(false);
      setSku('');
      setName('');
      setDescription('');
      await loadData();
    } catch (err: any) {
      setError(err?.message || 'Failed to create ingredient');
    }
  };

  const handleWastage = async () => {
    if (!wastageTarget) return;
    setError('');
    try {
      await apiRequest(`/ingredients/${wastageTarget.id}/wastage`, {
        method: 'POST',
        body: JSON.stringify({
          wastageType,
          quantity: Number(wastageQty),
          reason: wastageReason,
        }),
      });
      setWastageTarget(null);
      setWastageQty('');
      setWastageReason('');
      await loadData();
    } catch (err: any) {
      setError(err?.message || 'Failed to record wastage');
    }
  };

  const handleAdjust = async () => {
    if (!adjustTarget) return;
    setError('');
    try {
      await apiRequest(`/ingredients/${adjustTarget.id}/adjust`, {
        method: 'POST',
        body: JSON.stringify({
          newStockQuantity: Number(adjustQty),
          movementType: 'STOCK_COUNT_ADJUSTMENT',
          reason: adjustReason,
        }),
      });
      setAdjustTarget(null);
      setAdjustQty('');
      setAdjustReason('');
      await loadData();
    } catch (err: any) {
      setError(err?.message || 'Failed to adjust stock');
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-2xl font-bold text-kilifi-chocolate">
            Ingredient Inventory & Wastage
          </h2>
          <p className="text-xs text-kilifi-chocolate-soft">
            Track raw ingredients, unit conversions, reorder alerts, wastage, and stock adjustments
          </p>
        </div>
        <div className="flex gap-2">
          <button
            onClick={loadMovements}
            className="inline-flex items-center gap-1.5 rounded-xl border border-kilifi-cream-border bg-white px-3.5 py-2 text-sm font-medium hover:bg-kilifi-cream-warm"
          >
            <History className="h-4 w-4" /> Movement History
          </button>
          <button
            onClick={() => {
              setError('');
              setShowCreate(true);
            }}
            className="inline-flex items-center gap-1.5 rounded-xl bg-kilifi-pink px-4 py-2 text-sm font-semibold text-white hover:bg-kilifi-pink-dark"
          >
            <Plus className="h-4 w-4" /> Add Ingredient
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
              <th className="px-4 py-3">SKU & Name</th>
              <th className="px-4 py-3">Category / Supplier</th>
              <th className="px-4 py-3">Units & Conversion</th>
              <th className="px-4 py-3">Cost / Unit</th>
              <th className="px-4 py-3">Stock</th>
              <th className="px-4 py-3">Expiry</th>
              <th className="px-4 py-3 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-kilifi-cream-border">
            {loading ? (
              <tr>
                <td colSpan={7} className="px-4 py-8 text-center text-kilifi-chocolate-soft">
                  Loading ingredients...
                </td>
              </tr>
            ) : ingredients.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-4 py-8 text-center text-kilifi-chocolate-soft">
                  No ingredients yet. Click "Add Ingredient" to begin.
                </td>
              </tr>
            ) : (
              ingredients.map((ing) => (
                <tr key={ing.id} className="hover:bg-kilifi-cream-warm/40">
                  <td className="px-4 py-3">
                    <div className="font-semibold">{ing.name}</div>
                    <div className="font-mono text-xs text-kilifi-chocolate-soft">{ing.sku}</div>
                  </td>
                  <td className="px-4 py-3 text-xs">
                    <div className="font-semibold text-kilifi-pink">{ing.category}</div>
                    <div className="text-kilifi-chocolate-soft">{ing.supplier_name || '—'}</div>
                  </td>
                  <td className="px-4 py-3 text-xs">
                    1 {ing.purchase_unit} = {ing.conversion_factor} {ing.consumption_unit}
                  </td>
                  <td className="px-4 py-3 text-xs">
                    <div>
                      KSh {ing.purchase_cost.toLocaleString()} / {ing.purchase_unit}
                    </div>
                    <div className="text-kilifi-chocolate-soft">
                      KSh {ing.cost_per_consumption_unit} / {ing.consumption_unit}
                    </div>
                  </td>
                  <td className="px-4 py-3 text-xs">
                    <div className="flex items-center gap-1.5 font-bold">
                      {ing.is_low_stock && <AlertTriangle className="h-3.5 w-3.5 text-amber-600" />}
                      <span className={ing.is_low_stock ? 'text-red-600' : 'text-emerald-700'}>
                        {ing.current_stock} {ing.consumption_unit}
                      </span>
                    </div>
                    <div className="text-[11px] text-kilifi-chocolate-soft">
                      Reorder ≤ {ing.reorder_level} {ing.consumption_unit}
                    </div>
                  </td>
                  <td className="px-4 py-3 text-xs">
                    {ing.expiry_date ? new Date(ing.expiry_date).toLocaleDateString() : '—'}
                  </td>
                  <td className="px-4 py-3 text-right space-x-2 whitespace-nowrap">
                    <button
                      onClick={() => {
                        setError('');
                        setWastageTarget(ing);
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-red-200 px-2.5 py-1 text-xs font-medium text-red-700 hover:bg-red-50"
                    >
                      <Trash2 className="h-3.5 w-3.5" /> Wastage
                    </button>
                    <button
                      onClick={() => {
                        setError('');
                        setAdjustQty(String(ing.current_stock));
                        setAdjustTarget(ing);
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-kilifi-cream-border px-2.5 py-1 text-xs font-medium hover:bg-kilifi-cream-warm"
                    >
                      <Sliders className="h-3.5 w-3.5" /> Adjust
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Create Ingredient Modal */}
      {showCreate && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-3xl bg-white p-6 shadow-2xl space-y-4">
            <h3 className="font-bold text-lg">Add Ingredient</h3>
            <div className="grid grid-cols-2 gap-3 text-sm">
              <div>
                <label className="block text-xs font-semibold mb-1">SKU / Code</label>
                <input
                  value={sku}
                  onChange={(e) => setSku(e.target.value)}
                  placeholder="ING-001"
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">Name</label>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Heavy Cream"
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
              <div className="col-span-2">
                <label className="block text-xs font-semibold mb-1">Description</label>
                <input
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">Category</label>
                <input
                  value={category}
                  onChange={(e) => setCategory(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">Supplier</label>
                <select
                  value={supplierId}
                  onChange={(e) => setSupplierId(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                >
                  <option value="">None</option>
                  {suppliers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">Purchase Unit</label>
                <input
                  value={purchaseUnit}
                  onChange={(e) => setPurchaseUnit(e.target.value)}
                  placeholder="kg, L, pcs"
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">Consumption Unit</label>
                <input
                  value={consumptionUnit}
                  onChange={(e) => setConsumptionUnit(e.target.value)}
                  placeholder="g, ml, scoop, pcs"
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">Pack Size</label>
                <input
                  type="number"
                  step="0.01"
                  value={packSize}
                  onChange={(e) => setPackSize(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">
                  Conversion (1 {purchaseUnit} = ? {consumptionUnit})
                </label>
                <input
                  type="number"
                  step="0.0001"
                  value={conversionFactor}
                  onChange={(e) => setConversionFactor(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">
                  Purchase Cost (KSh / {purchaseUnit})
                </label>
                <input
                  type="number"
                  step="0.01"
                  value={purchaseCost}
                  onChange={(e) => setPurchaseCost(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">
                  Initial Stock ({consumptionUnit})
                </label>
                <input
                  type="number"
                  step="0.01"
                  value={currentStock}
                  onChange={(e) => setCurrentStock(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">
                  Reorder Level ({consumptionUnit})
                </label>
                <input
                  type="number"
                  step="0.01"
                  value={reorderLevel}
                  onChange={(e) => setReorderLevel(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">Expiry Date (Optional)</label>
                <input
                  type="date"
                  value={expiryDate}
                  onChange={(e) => setExpiryDate(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button onClick={() => setShowCreate(false)} className="px-4 py-2 text-sm text-kilifi-chocolate-soft">
                Cancel
              </button>
              <button
                onClick={handleCreate}
                className="rounded-xl bg-kilifi-pink px-4 py-2 text-sm font-semibold text-white hover:bg-kilifi-pink-dark"
              >
                Save Ingredient
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Wastage Modal */}
      {wastageTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-3xl bg-white p-6 shadow-2xl space-y-4">
            <h3 className="font-bold text-lg text-red-700">
              Record Wastage: {wastageTarget.name}
            </h3>
            <div className="space-y-3 text-sm">
              <select
                value={wastageType}
                onChange={(e) => setWastageType(e.target.value)}
                className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
              >
                <option value="WASTAGE_EXPIRED">Expired Ingredient</option>
                <option value="WASTAGE_SPOILED">Spoiled Ingredient</option>
                <option value="WASTAGE_PREP">Preparation Wastage</option>
                <option value="WASTAGE_DAMAGED">Damaged Stock</option>
              </select>
              <input
                type="number"
                step="0.01"
                value={wastageQty}
                onChange={(e) => setWastageQty(e.target.value)}
                placeholder={`Quantity lost (${wastageTarget.consumption_unit})`}
                className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
              />
              <input
                type="text"
                value={wastageReason}
                onChange={(e) => setWastageReason(e.target.value)}
                placeholder="Reason (required)"
                className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button onClick={() => setWastageTarget(null)} className="px-4 py-2 text-sm">
                Cancel
              </button>
              <button
                onClick={handleWastage}
                className="rounded-xl bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-700"
              >
                Record Wastage
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Stock Count Adjustment Modal */}
      {adjustTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-3xl bg-white p-6 shadow-2xl space-y-4">
            <h3 className="font-bold text-lg">Stock Count Adjustment: {adjustTarget.name}</h3>
            <div className="space-y-3 text-sm">
              <input
                type="number"
                step="0.01"
                value={adjustQty}
                onChange={(e) => setAdjustQty(e.target.value)}
                placeholder={`New physical count (${adjustTarget.consumption_unit})`}
                className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
              />
              <input
                type="text"
                value={adjustReason}
                onChange={(e) => setAdjustReason(e.target.value)}
                placeholder="Reason for adjustment (required)"
                className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button onClick={() => setAdjustTarget(null)} className="px-4 py-2 text-sm">
                Cancel
              </button>
              <button
                onClick={handleAdjust}
                className="rounded-xl bg-kilifi-pink px-4 py-2 text-sm font-semibold text-white"
              >
                Save Adjustment
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Movement History Modal */}
      {showMovements && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-3xl max-h-[85vh] flex flex-col rounded-3xl bg-white p-6 shadow-2xl">
            <div className="flex justify-between items-center mb-4">
              <h3 className="font-bold text-lg">Stock Movement History</h3>
              <button onClick={() => setShowMovements(false)} className="text-sm font-semibold">
                Close
              </button>
            </div>
            <div className="overflow-y-auto flex-1">
              <table className="w-full text-left text-xs">
                <thead className="border-b bg-kilifi-cream-warm">
                  <tr>
                    <th className="p-2">Date</th>
                    <th className="p-2">Ingredient</th>
                    <th className="p-2">Type</th>
                    <th className="p-2 text-right">Delta</th>
                    <th className="p-2 text-right">Balance</th>
                    <th className="p-2">Reason</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {movements.map((m) => (
                    <tr key={m.id}>
                      <td className="p-2">{new Date(m.created_at).toLocaleString()}</td>
                      <td className="p-2 font-medium">{m.ingredient_name}</td>
                      <td className="p-2 font-mono">{m.movement_type}</td>
                      <td
                        className={`p-2 text-right font-bold ${
                          m.quantity_delta >= 0 ? 'text-emerald-700' : 'text-red-700'
                        }`}
                      >
                        {m.quantity_delta >= 0 ? `+${m.quantity_delta}` : m.quantity_delta}{' '}
                        {m.consumption_unit}
                      </td>
                      <td className="p-2 text-right">
                        {m.balance_after} {m.consumption_unit}
                      </td>
                      <td className="p-2 text-kilifi-chocolate-soft">{m.reason || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
