import { useState } from 'react';
import { Edit2, Plus } from 'lucide-react';
import { apiRequest } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { useSync } from '../context/SyncContext';
import { Product } from '../types';

export function CatalogPage() {
  const { user } = useAuth();
  const { categories, products, refreshCatalog } = useSync();
  const [editing, setEditing] = useState<Product | null>(null);
  const [showCreate, setShowCreate] = useState(false);

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [imageUrl, setImageUrl] = useState('');
  const [basePrice, setBasePrice] = useState('');
  const [toppingsPrice, setToppingsPrice] = useState('');
  const [stockUnits, setStockUnits] = useState('');
  const [purchaseUnit, setPurchaseUnit] = useState('Packet');
  const [consumptionUnit, setConsumptionUnit] = useState('Scoop');
  const [scoopsPerPacket, setScoopsPerPacket] = useState('1');
  const [isActive, setIsActive] = useState(true);
  const [categoryId, setCategoryId] = useState('');
  const [error, setError] = useState('');

  const canEditPrices = user?.role === 'ADMIN' || Boolean(user?.can_manage_products);

  const openEdit = (p: Product) => {
    setError('');
    setEditing(p);
    setName(p.name);
    setDescription(p.description || '');
    setImageUrl(p.image_url || '');
    setBasePrice(String(p.base_price));
    setToppingsPrice(p.toppings_price !== null ? String(p.toppings_price) : '');
    setStockUnits(String(p.stock_units));
    setPurchaseUnit(p.purchase_unit || 'Packet');
    setConsumptionUnit(p.consumption_unit || 'Scoop');
    setScoopsPerPacket(String(p.scoops_per_packet || 1));
    setIsActive(p.is_active);
  };

  const handleSaveEdit = async () => {
    if (!editing) return;
    setError('');
    try {
      const payload: Record<string, unknown> = {
        stock_units: Number(stockUnits),
      };
      if (canEditPrices) {
        payload.name = name;
        payload.description = description || null;
        payload.image_url = imageUrl || null;
        payload.base_price = Number(basePrice);
        payload.toppings_price = toppingsPrice ? Number(toppingsPrice) : null;
        payload.purchase_unit = purchaseUnit;
        payload.consumption_unit = consumptionUnit;
        payload.scoops_per_packet = Number(scoopsPerPacket || 1);
        payload.is_active = isActive;
      }
      await apiRequest(`/catalog/products/${editing.id}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      setEditing(null);
      await refreshCatalog();
    } catch (err: any) {
      setError(err?.message || 'Failed to update product');
    }
  };

  const handleCreateProduct = async () => {
    setError('');
    try {
      await apiRequest('/catalog/products', {
        method: 'POST',
        body: JSON.stringify({
          category_id: categoryId || categories[0]?.id,
          name,
          description: description || null,
          image_url: imageUrl || null,
          base_price: Number(basePrice),
          toppings_price: toppingsPrice ? Number(toppingsPrice) : null,
          stock_units: Number(stockUnits || 100),
          is_active: true,
        }),
      });
      setShowCreate(false);
      setName('');
      setDescription('');
      setImageUrl('');
      setBasePrice('');
      setToppingsPrice('');
      setStockUnits('');
      await refreshCatalog();
    } catch (err: any) {
      setError(err?.message || 'Failed to create product');
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="font-display text-2xl font-bold text-kilifi-chocolate">
            Product Catalogue & Inventory
          </h2>
          <p className="text-xs text-kilifi-chocolate-soft">
            Manage Ice Cream Shop Kilifi menu items, prices, and stock levels
          </p>
        </div>

        {canEditPrices && (
          <button
            onClick={() => {
              setError('');
              setCategoryId(categories[0]?.id || '');
              setName('');
              setBasePrice('');
              setToppingsPrice('');
              setStockUnits('100');
              setShowCreate(true);
            }}
            className="inline-flex items-center gap-1.5 rounded-xl bg-kilifi-pink px-4 py-2 text-sm font-semibold text-white hover:bg-kilifi-pink-dark"
          >
            <Plus className="h-4 w-4" /> Add Product
          </button>
        )}
      </div>

      <div className="rounded-2xl border border-kilifi-cream-border bg-white shadow-sm overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-kilifi-cream-border bg-kilifi-cream-warm text-xs uppercase text-kilifi-chocolate-soft">
            <tr>
              <th className="px-4 py-3">Category</th>
              <th className="px-4 py-3">Product / Flavour</th>
              <th className="px-4 py-3">Base / Plain</th>
              <th className="px-4 py-3">With Toppings</th>
              <th className="px-4 py-3">Stock</th>
              <th className="px-4 py-3">Status</th>
              <th className="px-4 py-3 text-right">Edit</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-kilifi-cream-border">
            {products.map((p) => (
              <tr key={p.id} className="hover:bg-kilifi-cream-warm/40">
                <td className="px-4 py-3 text-xs font-semibold text-kilifi-pink">
                  {p.category_name}
                </td>
                <td className="px-4 py-3 font-medium">
                  <div>{p.name}</div>
                  <div className="text-[11px] text-kilifi-chocolate-soft">
                    1 {p.purchase_unit || 'Packet'} = {p.scoops_per_packet || 1}{' '}
                    {p.consumption_unit || 'Scoop'}(s)
                  </div>
                </td>
                <td className="px-4 py-3">KSh {p.base_price.toLocaleString()}</td>
                <td className="px-4 py-3">
                  {p.toppings_price !== null ? `KSh ${p.toppings_price.toLocaleString()}` : '—'}
                </td>
                <td className="px-4 py-3">
                  <span
                    className={`font-semibold ${
                      p.stock_units <= p.low_stock_threshold ? 'text-red-600' : 'text-kilifi-chocolate'
                    }`}
                  >
                    {p.stock_units}
                  </span>
                </td>
                <td className="px-4 py-3 text-xs">
                  <span
                    className={`rounded-full px-2.5 py-0.5 font-semibold ${
                      p.is_active ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-600'
                    }`}
                  >
                    {p.is_active ? 'Active' : 'Inactive'}
                  </span>
                </td>
                <td className="px-4 py-3 text-right">
                  <button
                    onClick={() => openEdit(p)}
                    className="inline-flex items-center gap-1 rounded-lg border border-kilifi-cream-border px-2.5 py-1 text-xs font-medium hover:bg-kilifi-cream-warm"
                  >
                    <Edit2 className="h-3.5 w-3.5" /> Edit
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Edit Modal */}
      {editing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-3xl bg-white p-6 shadow-2xl space-y-4">
            <h3 className="font-bold text-lg">Edit {editing.name}</h3>
            {error && <div className="rounded-xl bg-red-50 px-3 py-2 text-xs text-red-700">{error}</div>}
            <div className="space-y-3 text-sm">
              {canEditPrices && (
                <>
                  <div>
                    <label className="block text-xs font-semibold mb-1">Product Name</label>
                    <input
                      type="text"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-semibold mb-1">Base / Plain (KSh)</label>
                      <input
                        type="number"
                        value={basePrice}
                        onChange={(e) => setBasePrice(e.target.value)}
                        className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold mb-1">With Toppings (KSh)</label>
                      <input
                        type="number"
                        value={toppingsPrice}
                        onChange={(e) => setToppingsPrice(e.target.value)}
                        placeholder="Optional"
                        className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                      />
                    </div>
                  </div>
                </>
              )}
              <div>
                <label className="block text-xs font-semibold mb-1">Stock Units (Scoops)</label>
                <input
                  type="number"
                  value={stockUnits}
                  onChange={(e) => setStockUnits(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
              {canEditPrices && (
                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <label className="block text-xs font-semibold mb-1">Purchase Unit</label>
                    <input
                      type="text"
                      value={purchaseUnit}
                      onChange={(e) => setPurchaseUnit(e.target.value)}
                      className="w-full rounded-xl border border-kilifi-cream-border px-2.5 py-2"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold mb-1">Consumption Unit</label>
                    <input
                      type="text"
                      value={consumptionUnit}
                      onChange={(e) => setConsumptionUnit(e.target.value)}
                      className="w-full rounded-xl border border-kilifi-cream-border px-2.5 py-2"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold mb-1">Scoops / Packet</label>
                    <input
                      type="number"
                      step="0.1"
                      value={scoopsPerPacket}
                      onChange={(e) => setScoopsPerPacket(e.target.value)}
                      className="w-full rounded-xl border border-kilifi-cream-border px-2.5 py-2"
                    />
                  </div>
                </div>
              )}
              {canEditPrices && (
                <label className="flex items-center gap-2 text-xs font-semibold">
                  <input
                    type="checkbox"
                    checked={isActive}
                    onChange={(e) => setIsActive(e.target.checked)}
                  />
                  Active on POS menu
                </label>
              )}
            </div>
            <div className="flex justify-end gap-2">
              <button onClick={() => setEditing(null)} className="px-4 py-2 text-sm text-kilifi-chocolate-soft">
                Cancel
              </button>
              <button
                onClick={handleSaveEdit}
                className="rounded-xl bg-kilifi-pink px-4 py-2 text-sm font-semibold text-white hover:bg-kilifi-pink-dark"
              >
                Save Changes
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Create Modal */}
      {showCreate && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-3xl bg-white p-6 shadow-2xl space-y-4">
            <h3 className="font-bold text-lg">Add Menu Product</h3>
            {error && <div className="rounded-xl bg-red-50 px-3 py-2 text-xs text-red-700">{error}</div>}
            <div className="space-y-3 text-sm">
              <div>
                <label className="block text-xs font-semibold mb-1">Category</label>
                <select
                  value={categoryId}
                  onChange={(e) => setCategoryId(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                >
                  {categories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">Product Name</label>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">Description (Optional)</label>
                <input
                  type="text"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">Image Upload / URL (Optional)</label>
                <input
                  type="file"
                  accept="image/*"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    const reader = new FileReader();
                    reader.onload = () => setImageUrl(String(reader.result || ''));
                    reader.readAsDataURL(file);
                  }}
                  className="w-full text-xs"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold mb-1">Base Price (KSh)</label>
                  <input
                    type="number"
                    value={basePrice}
                    onChange={(e) => setBasePrice(e.target.value)}
                    className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold mb-1">Toppings Price (KSh)</label>
                  <input
                    type="number"
                    value={toppingsPrice}
                    onChange={(e) => setToppingsPrice(e.target.value)}
                    className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">Initial Stock</label>
                <input
                  type="number"
                  value={stockUnits}
                  onChange={(e) => setStockUnits(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button onClick={() => setShowCreate(false)} className="px-4 py-2 text-sm text-kilifi-chocolate-soft">
                Cancel
              </button>
              <button
                onClick={handleCreateProduct}
                className="rounded-xl bg-kilifi-pink px-4 py-2 text-sm font-semibold text-white hover:bg-kilifi-pink-dark"
              >
                Create Product
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
