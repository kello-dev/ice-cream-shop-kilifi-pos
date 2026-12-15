import { useRef, useState } from 'react';
import { Edit2, IceCream, ImagePlus, Plus, RotateCcw, Trash2 } from 'lucide-react';
import { apiRequest } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { useSync } from '../context/SyncContext';
import { Product } from '../types';
import { getSellingOptionLabels } from '../utils/sellingOptions';

const ALLOWED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/svg+xml'];
const MAX_IMAGE_BYTES = 1400 * 1024; // ~1.4MB raw -> safely under 2MB JSON/base64 limit

export function CatalogPage() {
  const { user } = useAuth();
  const { categories, products, refreshCatalog } = useSync();
  const [editing, setEditing] = useState<Product | null>(null);
  const [showCreate, setShowCreate] = useState(false);

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [imageUrl, setImageUrl] = useState('');
  const [imageChanged, setImageChanged] = useState(false);
  const [saving, setSaving] = useState(false);
  const editFileInputRef = useRef<HTMLInputElement | null>(null);
  const createFileInputRef = useRef<HTMLInputElement | null>(null);
  const [basePrice, setBasePrice] = useState('');
  const [toppingsPrice, setToppingsPrice] = useState('');
  const [plainEnabled, setPlainEnabled] = useState(true);
  const [toppingsEnabled, setToppingsEnabled] = useState(false);
  const [stockUnits, setStockUnits] = useState('');
  const [purchaseUnit, setPurchaseUnit] = useState('Packet');
  const [consumptionUnit, setConsumptionUnit] = useState('Scoop');
  const [scoopsPerPacket, setScoopsPerPacket] = useState('1');
  const [isActive, setIsActive] = useState(true);
  const [categoryId, setCategoryId] = useState('');
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<Product | null>(null);
  const [deleteReason, setDeleteReason] = useState('');
  const [deleteConfirmed, setDeleteConfirmed] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');

  const isAdmin = user?.role === 'ADMIN';
  const canEditPrices = isAdmin || Boolean(user?.can_manage_products);
  const editOptionLabels = getSellingOptionLabels(editing?.category_name);
  const createOptionLabels = getSellingOptionLabels(
    categories.find((c) => c.id === categoryId)?.name
  );

  const handleDeleteProduct = async () => {
    if (!deleteTarget || deleting) return;
    setDeleteError('');
    setDeleting(true);
    try {
      const res = await apiRequest<{ action: string; message: string }>(
        `/catalog/products/${deleteTarget.id}`,
        {
          method: 'DELETE',
          body: JSON.stringify({ reason: deleteReason.trim() }),
        }
      );
      setSuccessMsg(res.message);
      setDeleteTarget(null);
      setDeleteReason('');
      setDeleteConfirmed(false);
      await refreshCatalog();
    } catch (err: any) {
      setDeleteError(err?.message || 'Failed to delete product');
    } finally {
      setDeleting(false);
    }
  };

  const handleImageFileSelect = async (file: File | undefined, isEditModal: boolean) => {
    if (!file) return;
    setError('');
    if (!ALLOWED_IMAGE_TYPES.includes(file.type)) {
      setError('Invalid image format. Please choose a PNG, JPG, WEBP, or SVG image.');
      return;
    }
    if (file.size === 0 || file.size > MAX_IMAGE_BYTES) {
      setError('Image must be non-empty and under 1.4 MB.');
      return;
    }

    try {
      if (file.type === 'image/svg+xml') {
        const text = await file.text();
        if (
          !/<svg[\s>]/i.test(text) ||
          /<script\b|<foreignObject\b|<iframe\b|<object\b|<embed\b|javascript\s*:|vbscript\s*:|data\s*:\s*text\/html|\bon[a-z]+\s*=/i.test(
            text
          )
        ) {
          setError('SVG file contains unsafe or invalid content.');
          return;
        }
      } else {
        const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
        const isPng =
          header.length >= 8 &&
          header[0] === 0x89 &&
          header[1] === 0x50 &&
          header[2] === 0x4e &&
          header[3] === 0x47;
        const isJpeg = header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
        const isWebp =
          header.length >= 12 &&
          String.fromCharCode(...header.slice(0, 4)) === 'RIFF' &&
          String.fromCharCode(...header.slice(8, 12)) === 'WEBP';
        if (!isPng && !isJpeg && !isWebp) {
          setError('File content does not match a valid PNG, JPG, or WEBP image.');
          return;
        }
      }
    } catch {
      setError('Failed to inspect selected image file.');
      return;
    }

    const reader = new FileReader();
    reader.onerror = () => {
      setError('Failed to read the selected image file. Please try another image.');
    };
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      if (!result.startsWith('data:image/')) {
        setError('Invalid image data. Please select a valid image file.');
        return;
      }
      setImageUrl(result);
      if (isEditModal) setImageChanged(true);
    };
    reader.readAsDataURL(file);
  };

  const openEdit = (p: Product) => {
    setError('');
    setEditing(p);
    setName(p.name);
    setDescription(p.description || '');
    setImageUrl(p.image_url || '');
    setImageChanged(false);
    setBasePrice(String(p.base_price));
    setToppingsPrice(p.toppings_price !== null ? String(p.toppings_price) : '');
    setPlainEnabled(p.plain_enabled ?? true);
    setToppingsEnabled(
      p.toppings_enabled ?? Boolean(p.has_toppings_option && p.toppings_price !== null)
    );
    setStockUnits(String(p.stock_units));
    setPurchaseUnit(p.purchase_unit || 'Packet');
    setConsumptionUnit(p.consumption_unit || 'Scoop');
    setScoopsPerPacket(String(p.scoops_per_packet || 1));
    setIsActive(p.is_active);
  };

  const handleSaveEdit = async () => {
    if (!editing || saving) return;
    setError('');
    setSaving(true);
    try {
      const payload: Record<string, unknown> = {
        stock_units: Number(stockUnits),
      };
      if (canEditPrices) {
        payload.name = name;
        payload.description = description || null;
        if (imageChanged) {
          payload.image_url = imageUrl || null;
        }
        if (!plainEnabled && !toppingsEnabled) {
          setError('At least one selling option (Plain or With Toppings) must be enabled.');
          setSaving(false);
          return;
        }
        if (toppingsEnabled && (!toppingsPrice || Number(toppingsPrice) < 0)) {
          setError('Please enter a valid complete price for With Toppings.');
          setSaving(false);
          return;
        }
        payload.base_price = plainEnabled ? Number(basePrice || 0) : Number(basePrice || toppingsPrice || 0);
        payload.toppings_price = toppingsPrice !== '' ? Number(toppingsPrice) : null;
        payload.plain_enabled = plainEnabled;
        payload.toppings_enabled = toppingsEnabled;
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
      setImageChanged(false);
      await refreshCatalog();
    } catch (err: any) {
      setError(err?.message || 'Failed to update product');
    } finally {
      setSaving(false);
    }
  };

  const handleCreateProduct = async () => {
    setError('');
    if (!plainEnabled && !toppingsEnabled) {
      setError('At least one selling option (Plain or With Toppings) must be enabled.');
      return;
    }
    if (toppingsEnabled && (!toppingsPrice || Number(toppingsPrice) < 0)) {
      setError('Please enter a valid complete price for With Toppings.');
      return;
    }
    try {
      await apiRequest('/catalog/products', {
        method: 'POST',
        body: JSON.stringify({
          category_id: categoryId || categories[0]?.id,
          name,
          description: description || null,
          image_url: imageUrl || null,
          base_price: plainEnabled ? Number(basePrice || 0) : Number(basePrice || toppingsPrice || 0),
          toppings_price: toppingsPrice !== '' ? Number(toppingsPrice) : null,
          plain_enabled: plainEnabled,
          toppings_enabled: toppingsEnabled,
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
      setPlainEnabled(true);
      setToppingsEnabled(false);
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
              setPlainEnabled(true);
              setToppingsEnabled(false);
              setStockUnits('100');
              setShowCreate(true);
            }}
            className="inline-flex items-center gap-1.5 rounded-xl bg-kilifi-pink px-4 py-2 text-sm font-semibold text-white hover:bg-kilifi-pink-dark"
          >
            <Plus className="h-4 w-4" /> Add Product
          </button>
        )}
      </div>

      {successMsg && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs font-semibold text-emerald-800">
          {successMsg}
        </div>
      )}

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
              <th className="px-4 py-3 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-kilifi-cream-border">
            {products
              .filter((p) => p.is_active)
              .map((p) => (
              <tr key={p.id} className="hover:bg-kilifi-cream-warm/40">
                <td className="px-4 py-3 text-xs font-semibold text-kilifi-pink">
                  {p.category_name}
                </td>
                <td className="px-4 py-3 font-medium">
                  <div className="flex items-center gap-3">
                    {p.image_url ? (
                      <img
                        src={p.image_url}
                        alt={p.name}
                        className="h-10 w-12 rounded-lg object-cover border border-kilifi-cream-border bg-kilifi-cream shrink-0"
                      />
                    ) : (
                      <div className="flex h-10 w-12 items-center justify-center rounded-lg border border-kilifi-cream-border bg-kilifi-cream text-kilifi-pink/60 shrink-0">
                        <IceCream className="h-5 w-5" />
                      </div>
                    )}
                    <div>
                      <div>
                        {p.name}
                        {p.description ? (
                          <span className="ml-1.5 text-xs font-normal text-kilifi-chocolate-soft">
                            ({p.description})
                          </span>
                        ) : null}
                      </div>
                      <div className="text-[11px] text-kilifi-chocolate-soft">
                        {(p.purchase_unit || 'Packet') === (p.consumption_unit || 'Scoop') &&
                        Number(p.scoops_per_packet || 1) === 1
                          ? `Unit: ${p.consumption_unit || 'Unit'} (1:1 stock)`
                          : `1 ${p.purchase_unit || 'Packet'} = ${p.scoops_per_packet || 1} ${
                              p.consumption_unit || 'Scoop'
                            }(s)`}
                      </div>
                    </div>
                  </div>
                </td>
                <td className="px-4 py-3">
                  {(p.plain_enabled ?? true) ? `KSh ${p.base_price.toLocaleString()}` : (
                    <span className="text-kilifi-chocolate-soft">Disabled</span>
                  )}
                </td>
                <td className="px-4 py-3">
                  {(p.toppings_enabled ?? Boolean(p.has_toppings_option && p.toppings_price !== null)) &&
                  p.toppings_price !== null ? (
                    `KSh ${p.toppings_price.toLocaleString()}`
                  ) : (
                    <span className="text-kilifi-chocolate-soft">—</span>
                  )}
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
                  <div className="inline-flex items-center gap-1.5">
                    <button
                      onClick={() => openEdit(p)}
                      className="inline-flex items-center gap-1 rounded-lg border border-kilifi-cream-border px-2.5 py-1 text-xs font-medium hover:bg-kilifi-cream-warm"
                    >
                      <Edit2 className="h-3.5 w-3.5" /> Edit
                    </button>
                    {isAdmin && (
                      <button
                        onClick={() => {
                          setDeleteError('');
                          setDeleteReason('');
                          setDeleteConfirmed(false);
                          setDeleteTarget(p);
                        }}
                        className="inline-flex items-center gap-1 rounded-lg border border-red-200 bg-red-50 px-2.5 py-1 text-xs font-semibold text-red-700 hover:bg-red-100"
                      >
                        <Trash2 className="h-3.5 w-3.5" /> Delete
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Edit Modal */}
      {editing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md max-h-[90vh] overflow-y-auto rounded-3xl bg-white p-6 shadow-2xl space-y-4">
            <h3 className="font-bold text-lg">Edit {editing.name}</h3>
            {error && <div className="rounded-xl bg-red-50 px-3 py-2 text-xs text-red-700">{error}</div>}
            <div className="space-y-3 text-sm">
              {canEditPrices && (
                <>
                  <div className="rounded-2xl border border-kilifi-cream-border bg-kilifi-cream/40 p-3 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-kilifi-chocolate">
                        {imageChanged ? 'New Image Preview' : 'Current Product Image'}
                      </span>
                      {imageChanged && (
                        <button
                          type="button"
                          onClick={() => {
                            setImageUrl(editing.image_url || '');
                            setImageChanged(false);
                            setError('');
                            if (editFileInputRef.current) editFileInputRef.current.value = '';
                          }}
                          className="inline-flex items-center gap-1 text-[11px] font-semibold text-amber-800 hover:underline"
                        >
                          <RotateCcw className="h-3 w-3" /> Cancel Image Change
                        </button>
                      )}
                    </div>
                    <div className="flex items-center gap-3">
                      {imageUrl ? (
                        <img
                          src={imageUrl}
                          alt={name || editing.name}
                          className="h-20 w-24 rounded-xl object-cover border border-kilifi-cream-border bg-white shrink-0"
                        />
                      ) : (
                        <div className="flex h-20 w-24 items-center justify-center rounded-xl border border-kilifi-cream-border bg-white text-kilifi-pink/60 shrink-0">
                          <IceCream className="h-7 w-7" />
                        </div>
                      )}
                      <div className="space-y-1.5">
                        <input
                          ref={editFileInputRef}
                          type="file"
                          accept="image/png,image/jpeg,image/webp,image/svg+xml"
                          className="hidden"
                          onChange={(e) => handleImageFileSelect(e.target.files?.[0], true)}
                        />
                        <button
                          type="button"
                          onClick={() => editFileInputRef.current?.click()}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-kilifi-pink bg-white px-3 py-1.5 text-xs font-semibold text-kilifi-pink hover:bg-kilifi-pink-light transition"
                        >
                          <ImagePlus className="h-3.5 w-3.5" />
                          {imageUrl ? 'Replace Image' : 'Change Image'}
                        </button>
                        <p className="text-[11px] text-kilifi-chocolate-soft">
                          PNG, JPG, WEBP or SVG (max 1.4 MB)
                        </p>
                      </div>
                    </div>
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
                    <label className="block text-xs font-semibold mb-1">Description / Size (Optional)</label>
                    <input
                      type="text"
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                      className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                    />
                  </div>
                  <div className="rounded-2xl border border-kilifi-cream-border bg-kilifi-cream/30 p-3 space-y-2.5">
                    <div className="text-xs font-semibold text-kilifi-chocolate">
                      Selling Options &amp; Complete Prices
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <div className="space-y-1.5">
                        <label className="flex items-center gap-2 text-xs font-semibold cursor-pointer">
                          <input
                            type="checkbox"
                            checked={plainEnabled}
                            onChange={(e) => setPlainEnabled(e.target.checked)}
                            className="rounded border-kilifi-cream-border text-kilifi-pink focus:ring-kilifi-pink"
                          />
                          {editOptionLabels.option1} (KSh)
                        </label>
                        <input
                          type="number"
                          min={0}
                          value={basePrice}
                          onChange={(e) => setBasePrice(e.target.value)}
                          disabled={!plainEnabled}
                          className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2 disabled:opacity-50"
                        />
                      </div>
                      <div className="space-y-1.5">
                        <label className="flex items-center gap-2 text-xs font-semibold cursor-pointer">
                          <input
                            type="checkbox"
                            checked={toppingsEnabled}
                            onChange={(e) => setToppingsEnabled(e.target.checked)}
                            className="rounded border-kilifi-cream-border text-kilifi-pink focus:ring-kilifi-pink"
                          />
                          {editOptionLabels.option2} (KSh)
                        </label>
                        <input
                          type="number"
                          min={0}
                          value={toppingsPrice}
                          onChange={(e) => setToppingsPrice(e.target.value)}
                          disabled={!toppingsEnabled}
                          placeholder="Complete price"
                          className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2 disabled:opacity-50"
                        />
                      </div>
                    </div>
                    <p className="text-[11px] text-kilifi-chocolate-soft">
                      Enter complete selling prices for each enabled option (not an add-on surcharge).
                    </p>
                  </div>
                </>
              )}
              <div>
                <label className="block text-xs font-semibold mb-1">
                  Stock Units ({consumptionUnit || 'Scoops'})
                </label>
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
              <button
                onClick={() => setEditing(null)}
                disabled={saving}
                className="px-4 py-2 text-sm text-kilifi-chocolate-soft disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                onClick={handleSaveEdit}
                disabled={saving}
                className="rounded-xl bg-kilifi-pink px-4 py-2 text-sm font-semibold text-white hover:bg-kilifi-pink-dark disabled:opacity-50"
              >
                {saving ? 'Saving...' : 'Save Changes'}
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
                <label className="block text-xs font-semibold mb-1">Product Image (Optional)</label>
                {imageUrl && (
                  <img
                    src={imageUrl}
                    alt="New product preview"
                    className="mb-2 h-16 w-20 rounded-xl object-cover border border-kilifi-cream-border"
                  />
                )}
                <input
                  ref={createFileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/svg+xml"
                  onChange={(e) => handleImageFileSelect(e.target.files?.[0], false)}
                  className="w-full text-xs"
                />
              </div>
              <div className="rounded-2xl border border-kilifi-cream-border bg-kilifi-cream/30 p-3 space-y-2.5">
                <div className="text-xs font-semibold text-kilifi-chocolate">
                  Selling Options &amp; Complete Prices
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <label className="flex items-center gap-2 text-xs font-semibold cursor-pointer">
                      <input
                        type="checkbox"
                        checked={plainEnabled}
                        onChange={(e) => setPlainEnabled(e.target.checked)}
                        className="rounded border-kilifi-cream-border text-kilifi-pink focus:ring-kilifi-pink"
                      />
                      {createOptionLabels.option1} (KSh)
                    </label>
                    <input
                      type="number"
                      min={0}
                      value={basePrice}
                      onChange={(e) => setBasePrice(e.target.value)}
                      disabled={!plainEnabled}
                      className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2 disabled:opacity-50"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="flex items-center gap-2 text-xs font-semibold cursor-pointer">
                      <input
                        type="checkbox"
                        checked={toppingsEnabled}
                        onChange={(e) => setToppingsEnabled(e.target.checked)}
                        className="rounded border-kilifi-cream-border text-kilifi-pink focus:ring-kilifi-pink"
                      />
                      {createOptionLabels.option2} (KSh)
                    </label>
                    <input
                      type="number"
                      min={0}
                      value={toppingsPrice}
                      onChange={(e) => setToppingsPrice(e.target.value)}
                      disabled={!toppingsEnabled}
                      placeholder="Complete price"
                      className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2 disabled:opacity-50"
                    />
                  </div>
                </div>
                <p className="text-[11px] text-kilifi-chocolate-soft">
                  Enter complete selling prices for each enabled option (not an add-on surcharge).
                </p>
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

      {/* Admin Delete / Archive Confirmation Modal */}
      {deleteTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-3xl bg-white p-6 shadow-2xl space-y-4">
            <h3 className="font-bold text-lg text-red-700">Delete Product — {deleteTarget.name}</h3>
            <p className="text-xs text-kilifi-chocolate-soft">
              If <strong>{deleteTarget.name}</strong> has no sales, purchase, or recipe history, it will be permanently deleted. If historical records exist, it will be safely archived and removed from the active Menu and POS while preserving historical reports.
            </p>
            {deleteError && (
              <div className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
                {deleteError}
              </div>
            )}
            <div className="space-y-3 text-sm">
              <div>
                <label className="block text-xs font-semibold mb-1">Deletion Reason (Required)</label>
                <input
                  type="text"
                  value={deleteReason}
                  onChange={(e) => setDeleteReason(e.target.value)}
                  placeholder="e.g. Discontinued item or duplicate entry"
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2 text-sm"
                />
              </div>
              <label className="flex items-start gap-2 text-xs font-semibold text-kilifi-chocolate">
                <input
                  type="checkbox"
                  checked={deleteConfirmed}
                  onChange={(e) => setDeleteConfirmed(e.target.checked)}
                  className="mt-0.5"
                />
                <span>I confirm I want to remove {deleteTarget.name} from the active menu.</span>
              </label>
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={deleting}
                onClick={() => setDeleteTarget(null)}
                className="px-4 py-2 text-sm text-kilifi-chocolate-soft"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleting || deleteReason.trim().length < 3 || !deleteConfirmed}
                onClick={handleDeleteProduct}
                className="rounded-xl bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-700 disabled:opacity-50"
              >
                {deleting ? 'Deleting...' : 'Confirm Delete'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
