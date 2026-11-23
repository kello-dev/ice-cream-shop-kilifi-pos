import { useEffect, useState } from 'react';
import { Copy, Edit2, History, Plus, Power, Trash2 } from 'lucide-react';
import { apiRequest } from '../api/client';
import { useSync } from '../context/SyncContext';

export function RecipesPage() {
  const { products, refreshCatalog } = useSync();
  const [recipes, setRecipes] = useState<any[]>([]);
  const [ingredients, setIngredients] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [showModal, setShowModal] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [productId, setProductId] = useState('');
  const [servingsYield, setServingsYield] = useState('1');
  const [instructions, setInstructions] = useState('');
  const [rows, setRows] = useState<Array<{ ingredientId: string; quantity: string; unit: string }>>([]);

  const [versionsModal, setVersionsModal] = useState<{ name: string; versions: any[] } | null>(null);

  const loadData = async () => {
    setLoading(true);
    try {
      const [recRes, ingRes] = await Promise.all([
        apiRequest<{ recipes: any[] }>('/recipes'),
        apiRequest<{ ingredients: any[] }>('/ingredients'),
      ]);
      setRecipes(recRes.recipes);
      setIngredients(ingRes.ingredients);
    } catch (err: any) {
      setError(err?.message || 'Failed to load recipes');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, []);

  const openCreate = () => {
    setError('');
    setEditingId(null);
    setName('');
    setProductId('');
    setServingsYield('1');
    setInstructions('');
    setRows(
      ingredients[0]
        ? [{ ingredientId: ingredients[0].id, quantity: '100', unit: ingredients[0].consumption_unit }]
        : []
    );
    setShowModal(true);
  };

  const openEdit = (r: any) => {
    setError('');
    setEditingId(r.id);
    setName(r.name);
    setProductId(r.product_id || '');
    setServingsYield(String(r.servings_yield || 1));
    setInstructions(r.instructions || '');
    setRows(
      r.ingredients.map((i: any) => ({
        ingredientId: i.ingredient_id,
        quantity: String(i.quantity),
        unit: i.unit,
      }))
    );
    setShowModal(true);
  };

  const handleSave = async () => {
    setError('');
    try {
      const payload = {
        name,
        productId: productId || null,
        servingsYield: Number(servingsYield || 1),
        instructions: instructions || null,
        ingredients: rows.map((r) => ({
          ingredientId: r.ingredientId,
          quantity: Number(r.quantity),
          unit: r.unit,
        })),
      };
      if (editingId) {
        await apiRequest(`/recipes/${editingId}`, { method: 'PUT', body: JSON.stringify(payload) });
      } else {
        await apiRequest('/recipes', { method: 'POST', body: JSON.stringify(payload) });
      }
      setShowModal(false);
      await loadData();
      await refreshCatalog();
    } catch (err: any) {
      setError(err?.message || 'Failed to save recipe');
    }
  };

  const handleDuplicate = async (id: string) => {
    await apiRequest(`/recipes/${id}/duplicate`, { method: 'POST' });
    await loadData();
  };

  const handleToggleActive = async (r: any) => {
    await apiRequest(`/recipes/${r.id}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ is_active: !r.is_active }),
    });
    await loadData();
    await refreshCatalog();
  };

  const viewVersions = async (r: any) => {
    const res = await apiRequest<{ versions: any[] }>(`/recipes/${r.id}/versions`);
    setVersionsModal({ name: r.name, versions: res.versions });
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="font-display text-2xl font-bold text-kilifi-chocolate">
            Recipes, Versioning & Costing
          </h2>
          <p className="text-xs text-kilifi-chocolate-soft">
            Dynamic recipes with automatic ingredient cost, gross profit, and version history
          </p>
        </div>
        <button
          onClick={openCreate}
          className="inline-flex items-center gap-1.5 rounded-xl bg-kilifi-pink px-4 py-2 text-sm font-semibold text-white hover:bg-kilifi-pink-dark"
        >
          <Plus className="h-4 w-4" /> New Recipe
        </button>
      </div>

      {error && (
        <div className="rounded-xl bg-red-50 border border-red-200 px-4 py-2.5 text-sm text-red-700">
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {loading ? (
          <div className="col-span-2 py-8 text-center text-sm text-kilifi-chocolate-soft">
            Loading recipes...
          </div>
        ) : recipes.length === 0 ? (
          <div className="col-span-2 rounded-2xl border border-kilifi-cream-border bg-white p-8 text-center text-sm text-kilifi-chocolate-soft">
            No recipes created yet. Add ingredients first, then create a recipe.
          </div>
        ) : (
          recipes.map((r) => (
            <div
              key={r.id}
              className="rounded-2xl border border-kilifi-cream-border bg-white p-5 shadow-sm space-y-3"
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="font-bold text-base text-kilifi-chocolate">{r.name}</h3>
                    <span className="rounded-full bg-kilifi-pink-light px-2 py-0.5 text-[11px] font-semibold text-kilifi-pink">
                      v{r.version_number}
                    </span>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                        r.is_active ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-600'
                      }`}
                    >
                      {r.is_active ? 'Active' : 'Inactive'}
                    </span>
                  </div>
                  <div className="text-xs text-kilifi-chocolate-soft mt-0.5">
                    Linked Product: <strong>{r.product_name || 'Unlinked'}</strong> • Yield:{' '}
                    {r.servings_yield} serving(s)
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => openEdit(r)}
                    title="Edit (creates new version)"
                    className="rounded-lg border border-kilifi-cream-border p-1.5 hover:bg-kilifi-cream-warm"
                  >
                    <Edit2 className="h-3.5 w-3.5" />
                  </button>
                  <button
                    onClick={() => handleDuplicate(r.id)}
                    title="Duplicate recipe"
                    className="rounded-lg border border-kilifi-cream-border p-1.5 hover:bg-kilifi-cream-warm"
                  >
                    <Copy className="h-3.5 w-3.5" />
                  </button>
                  <button
                    onClick={() => viewVersions(r)}
                    title="Version history"
                    className="rounded-lg border border-kilifi-cream-border p-1.5 hover:bg-kilifi-cream-warm"
                  >
                    <History className="h-3.5 w-3.5" />
                  </button>
                  <button
                    onClick={() => handleToggleActive(r)}
                    title="Activate / Deactivate"
                    className="rounded-lg border border-kilifi-cream-border p-1.5 hover:bg-kilifi-cream-warm"
                  >
                    <Power className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-4 gap-2 rounded-xl bg-kilifi-cream-warm p-3 text-xs">
                <div>
                  <div className="text-kilifi-chocolate-soft">Recipe Cost</div>
                  <div className="font-bold">KSh {r.total_recipe_cost.toFixed(2)}</div>
                </div>
                <div>
                  <div className="text-kilifi-chocolate-soft">Cost / Serving</div>
                  <div className="font-bold text-kilifi-pink">KSh {r.cost_per_serving.toFixed(2)}</div>
                </div>
                <div>
                  <div className="text-kilifi-chocolate-soft">Selling Price</div>
                  <div className="font-bold">
                    {r.selling_price !== null ? `KSh ${r.selling_price.toLocaleString()}` : '—'}
                  </div>
                </div>
                <div>
                  <div className="text-kilifi-chocolate-soft">Est. Margin</div>
                  <div className="font-bold text-emerald-700">
                    {r.estimated_gross_margin_pct !== null ? `${r.estimated_gross_margin_pct}%` : '—'}
                  </div>
                </div>
              </div>

              <div className="text-xs space-y-1">
                {r.ingredients.map((ing: any) => (
                  <div key={ing.id} className="flex justify-between text-kilifi-chocolate-soft">
                    <span>
                      {ing.ingredient_name}: {ing.quantity} {ing.unit}
                    </span>
                    <span>KSh {ing.line_cost.toFixed(2)}</span>
                  </div>
                ))}
              </div>
            </div>
          ))
        )}
      </div>

      {/* Create / Edit Modal */}
      {showModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-3xl bg-white p-6 shadow-2xl space-y-4">
            <h3 className="font-bold text-lg">
              {editingId ? 'Edit Recipe (Creates New Version)' : 'Create New Recipe'}
            </h3>
            <div className="grid grid-cols-2 gap-3 text-sm">
              <div>
                <label className="block text-xs font-semibold mb-1">Recipe Name</label>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">Linked Product</label>
                <select
                  value={productId}
                  onChange={(e) => setProductId(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                >
                  <option value="">Unlinked</option>
                  {products.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.category_name} – {p.name} (KSh {p.base_price})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">Servings Yield</label>
                <input
                  type="number"
                  step="0.1"
                  value={servingsYield}
                  onChange={(e) => setServingsYield(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">Preparation Instructions</label>
                <input
                  value={instructions}
                  onChange={(e) => setInstructions(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex justify-between items-center">
                <span className="text-xs font-bold uppercase text-kilifi-chocolate-soft">
                  Ingredients
                </span>
                <button
                  type="button"
                  onClick={() =>
                    ingredients[0] &&
                    setRows([
                      ...rows,
                      {
                        ingredientId: ingredients[0].id,
                        quantity: '10',
                        unit: ingredients[0].consumption_unit,
                      },
                    ])
                  }
                  className="text-xs font-semibold text-kilifi-pink hover:underline"
                >
                  + Add Ingredient Row
                </button>
              </div>
              {rows.map((row, idx) => (
                <div key={idx} className="grid grid-cols-12 gap-2 items-center">
                  <select
                    value={row.ingredientId}
                    onChange={(e) => {
                      const next = [...rows];
                      next[idx].ingredientId = e.target.value;
                      setRows(next);
                    }}
                    className="col-span-6 rounded-xl border border-kilifi-cream-border px-2.5 py-2 text-xs"
                  >
                    {ingredients.map((i) => (
                      <option key={i.id} value={i.id}>
                        {i.name} ({i.consumption_unit})
                      </option>
                    ))}
                  </select>
                  <input
                    type="number"
                    step="0.01"
                    value={row.quantity}
                    onChange={(e) => {
                      const next = [...rows];
                      next[idx].quantity = e.target.value;
                      setRows(next);
                    }}
                    className="col-span-3 rounded-xl border border-kilifi-cream-border px-2.5 py-2 text-xs"
                  />
                  <input
                    value={row.unit}
                    onChange={(e) => {
                      const next = [...rows];
                      next[idx].unit = e.target.value;
                      setRows(next);
                    }}
                    className="col-span-2 rounded-xl border border-kilifi-cream-border px-2.5 py-2 text-xs"
                  />
                  <button
                    onClick={() => setRows(rows.filter((_, i) => i !== idx))}
                    className="col-span-1 text-red-600"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              ))}
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button onClick={() => setShowModal(false)} className="px-4 py-2 text-sm">
                Cancel
              </button>
              <button
                onClick={handleSave}
                className="rounded-xl bg-kilifi-pink px-4 py-2 text-sm font-semibold text-white"
              >
                Save Recipe
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Version History Modal */}
      {versionsModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-xl max-h-[85vh] overflow-y-auto rounded-3xl bg-white p-6 shadow-2xl space-y-4">
            <div className="flex justify-between items-center">
              <h3 className="font-bold text-lg">Version History: {versionsModal.name}</h3>
              <button onClick={() => setVersionsModal(null)} className="text-sm font-semibold">
                Close
              </button>
            </div>
            {versionsModal.versions.map((v) => (
              <div key={v.id} className="rounded-2xl border border-kilifi-cream-border p-4 text-xs space-y-2">
                <div className="flex justify-between font-bold">
                  <span>Version {v.version_number}</span>
                  <span className="text-kilifi-pink">Cost/Serving: KSh {v.cost_per_serving.toFixed(2)}</span>
                </div>
                <div className="text-kilifi-chocolate-soft">
                  {new Date(v.created_at).toLocaleString()} • By {v.created_by_name || 'System'}
                </div>
                {v.ingredients.map((i: any) => (
                  <div key={i.id} className="flex justify-between">
                    <span>
                      {i.ingredient_name}: {i.quantity} {i.unit}
                    </span>
                    <span>KSh {i.line_cost.toFixed(2)}</span>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
