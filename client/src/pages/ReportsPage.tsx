import { useEffect, useState } from 'react';
import { Download, Printer } from 'lucide-react';
import { apiRequest, getAuthToken } from '../api/client';

export function ReportsPage() {
  const [tab, setTab] = useState<'SALES' | 'INVENTORY'>('SALES');
  const [data, setData] = useState<any | null>(null);
  const [invData, setInvData] = useState<any | null>(null);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const loadReports = async () => {
    setLoading(true);
    setError('');
    try {
      const qs = new URLSearchParams();
      if (from) qs.set('from', new Date(from).toISOString());
      if (to) qs.set('to', new Date(`${to}T23:59:59`).toISOString());
      const [salesRes, invRes] = await Promise.all([
        apiRequest(`/reports/overview?${qs.toString()}`),
        apiRequest('/reports/inventory-analytics'),
      ]);
      setData(salesRes);
      setInvData(invRes);
    } catch (err: any) {
      setError(err?.message || 'Failed to load reports (online connection required)');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadReports();
  }, []);

  const handleExportCsv = async () => {
    const token = getAuthToken();
    const res = await fetch('/api/reports/export', {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'kilifi-pos-sales-report.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-6">
      <div className="no-print flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h2 className="font-display text-2xl font-bold text-kilifi-chocolate">
            Business Analytics & Reports
          </h2>
          <p className="text-xs text-kilifi-chocolate-soft">
            Ice Cream Shop Kilifi – Sales, Flavours, Toppings, Cashiers & Payments
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            type="date"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
            className="rounded-xl border border-kilifi-cream-border bg-white px-3 py-1.5 text-xs"
          />
          <input
            type="date"
            value={to}
            onChange={(e) => setTo(e.target.value)}
            className="rounded-xl border border-kilifi-cream-border bg-white px-3 py-1.5 text-xs"
          />
          <button
            onClick={loadReports}
            className="rounded-xl bg-kilifi-pink px-3 py-1.5 text-xs font-semibold text-white hover:bg-kilifi-pink-dark"
          >
            Apply Filter
          </button>
          <button
            onClick={handleExportCsv}
            className="inline-flex items-center gap-1.5 rounded-xl border border-kilifi-cream-border bg-white px-3 py-1.5 text-xs font-semibold hover:bg-kilifi-cream-warm"
          >
            <Download className="h-3.5 w-3.5" /> Export CSV
          </button>
          <button
            onClick={() => window.print()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-kilifi-cream-border bg-white px-3 py-1.5 text-xs font-semibold hover:bg-kilifi-cream-warm"
          >
            <Printer className="h-3.5 w-3.5" /> Print Report
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-xl bg-red-50 border border-red-200 p-4 text-sm text-red-700">
          {error}
        </div>
      )}

      <div className="no-print flex gap-2 border-b border-kilifi-cream-border pb-2">
        <button
          onClick={() => setTab('SALES')}
          className={`rounded-xl px-4 py-1.5 text-xs font-semibold ${
            tab === 'SALES' ? 'bg-kilifi-pink text-white' : 'bg-white border border-kilifi-cream-border'
          }`}
        >
          Sales & Flavour Analytics
        </button>
        <button
          onClick={() => setTab('INVENTORY')}
          className={`rounded-xl px-4 py-1.5 text-xs font-semibold ${
            tab === 'INVENTORY' ? 'bg-kilifi-pink text-white' : 'bg-white border border-kilifi-cream-border'
          }`}
        >
          Inventory, Recipes, Wastage & Shifts
        </button>
      </div>

      {loading || !data ? (
        <div className="py-12 text-center text-sm text-kilifi-chocolate-soft">
          Loading business analytics...
        </div>
      ) : tab === 'INVENTORY' && invData ? (
        <div className="space-y-6">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4">
              <h3 className="font-bold text-sm text-amber-900 mb-2">
                Low-Stock Alerts ({invData.lowStockAlerts.length})
              </h3>
              {invData.lowStockAlerts.length === 0 ? (
                <p className="text-xs text-amber-800">All ingredients above reorder level.</p>
              ) : (
                <div className="space-y-1 text-xs">
                  {invData.lowStockAlerts.map((i: any) => (
                    <div key={i.id} className="flex justify-between">
                      <span className="font-semibold">{i.name}</span>
                      <span className="text-red-700 font-bold">
                        {i.current_stock} / {i.reorder_level} {i.consumption_unit}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm">
              <h3 className="font-bold text-sm mb-2">Ingredient Consumption</h3>
              <div className="space-y-1.5 text-xs max-h-48 overflow-y-auto">
                {invData.ingredientConsumption.map((c: any) => (
                  <div key={c.ingredient_id} className="flex justify-between">
                    <span>{c.ingredient_name}</span>
                    <span>
                      {c.total_consumed} {c.consumption_unit} •{' '}
                      <strong>KSh {c.consumption_cost.toFixed(2)}</strong>
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm overflow-x-auto">
              <h3 className="font-bold text-sm mb-2">Product Profitability</h3>
              <table className="w-full text-left text-xs">
                <thead className="border-b text-kilifi-chocolate-soft">
                  <tr>
                    <th className="py-1.5">Product</th>
                    <th className="py-1.5 text-right">Sold</th>
                    <th className="py-1.5 text-right">Revenue</th>
                    <th className="py-1.5 text-right">COGS</th>
                    <th className="py-1.5 text-right">Profit</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {invData.productProfitability.map((p: any) => (
                    <tr key={p.product_id}>
                      <td className="py-1.5 font-medium">{p.product_name}</td>
                      <td className="py-1.5 text-right">{p.units_sold}</td>
                      <td className="py-1.5 text-right">KSh {p.revenue.toLocaleString()}</td>
                      <td className="py-1.5 text-right">
                        {p.has_recipe ? `KSh ${p.total_cogs.toFixed(2)}` : 'No recipe'}
                      </td>
                      <td className="py-1.5 text-right font-bold text-emerald-700">
                        KSh {p.gross_profit.toFixed(2)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm overflow-x-auto">
              <h3 className="font-bold text-sm mb-2">Ingredient Stock on Hand</h3>
              <table className="w-full text-left text-xs">
                <thead className="border-b text-kilifi-chocolate-soft">
                  <tr>
                    <th className="py-1.5">Ingredient</th>
                    <th className="py-1.5 text-right">Stock</th>
                    <th className="py-1.5 text-right">Value</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {invData.stockOnHand.map((s: any) => (
                    <tr key={s.id}>
                      <td className="py-1.5 font-medium">{s.name}</td>
                      <td className="py-1.5 text-right">
                        {s.current_stock} {s.consumption_unit}
                      </td>
                      <td className="py-1.5 text-right font-semibold">
                        KSh {Number(s.stock_value || 0).toFixed(2)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 text-xs">
            <div className="rounded-2xl border bg-white p-4 shadow-sm">
              <h3 className="font-bold text-sm mb-2">Wastage</h3>
              {invData.wastage.map((w: any) => (
                <div key={w.id} className="border-b py-1.5">
                  <div className="font-semibold">
                    {w.ingredient_name} (-{w.quantity} {w.consumption_unit})
                  </div>
                  <div className="text-kilifi-chocolate-soft">
                    {w.movement_type} • {w.reason}
                  </div>
                </div>
              ))}
            </div>

            <div className="rounded-2xl border bg-white p-4 shadow-sm">
              <h3 className="font-bold text-sm mb-2">Recipe Cost Changes</h3>
              {invData.recipeCostChanges.map((rc: any, idx: number) => (
                <div key={idx} className="flex justify-between border-b py-1.5">
                  <span>
                    {rc.recipe_name} (v{rc.version_number})
                  </span>
                  <strong>KSh {rc.cost_per_serving.toFixed(2)}/srv</strong>
                </div>
              ))}
            </div>

            <div className="rounded-2xl border bg-white p-4 shadow-sm">
              <h3 className="font-bold text-sm mb-2">Shift Reconciliation</h3>
              {invData.shiftReconciliation.map((sh: any) => (
                <div key={sh.id} className="flex justify-between border-b py-1.5">
                  <span>
                    {sh.cashier_name} ({sh.status})
                  </span>
                  <strong>
                    Var: {sh.cash_variance !== null ? `KSh ${sh.cash_variance}` : 'Open'}
                  </strong>
                </div>
              ))}
            </div>
          </div>
        </div>
      ) : (
        <>
          {/* Summary KPIs */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm">
              <div className="text-xs font-semibold text-kilifi-chocolate-soft">Total Revenue</div>
              <div className="mt-1 text-2xl font-bold text-kilifi-pink">
                KSh {data.summary.gross_revenue.toLocaleString()}
              </div>
              <div className="text-xs text-kilifi-chocolate-soft mt-1">
                {data.summary.completed_orders} completed orders
              </div>
            </div>

            <div className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm">
              <div className="text-xs font-semibold text-kilifi-chocolate-soft">
                Pending Electronic
              </div>
              <div className="mt-1 text-2xl font-bold text-amber-700">
                KSh {data.summary.pending_amount.toLocaleString()}
              </div>
              <div className="text-xs text-kilifi-chocolate-soft mt-1">
                {data.summary.pending_orders} awaiting verification
              </div>
            </div>

            <div className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm">
              <div className="text-xs font-semibold text-kilifi-chocolate-soft">Discounts Given</div>
              <div className="mt-1 text-2xl font-bold text-kilifi-chocolate">
                KSh {data.summary.total_discounts.toLocaleString()}
              </div>
              <div className="text-xs text-kilifi-chocolate-soft mt-1">Admin authorized</div>
            </div>

            <div className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm">
              <div className="text-xs font-semibold text-kilifi-chocolate-soft">Refunds</div>
              <div className="mt-1 text-2xl font-bold text-red-700">
                KSh {data.summary.refunded_amount.toLocaleString()}
              </div>
              <div className="text-xs text-kilifi-chocolate-soft mt-1">
                {data.summary.refunded_orders} refunded orders
              </div>
            </div>
          </div>

          {/* Daily / Weekly / Monthly */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            {[
              { title: 'Daily Sales', rows: data.dailySales },
              { title: 'Weekly Sales', rows: data.weeklySales },
              { title: 'Monthly Sales', rows: data.monthlySales },
            ].map((section) => (
              <div
                key={section.title}
                className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm"
              >
                <h3 className="font-bold text-sm text-kilifi-chocolate mb-3">{section.title}</h3>
                {section.rows.length === 0 ? (
                  <p className="text-xs text-kilifi-chocolate-soft">No sales recorded.</p>
                ) : (
                  <div className="space-y-2 max-h-56 overflow-y-auto text-xs">
                    {section.rows.map((r: any) => (
                      <div
                        key={r.period}
                        className="flex items-center justify-between border-b border-kilifi-cream-border/60 pb-1.5"
                      >
                        <span className="font-medium">{r.period}</span>
                        <span>
                          {r.orders} orders •{' '}
                          <strong className="text-kilifi-pink">
                            KSh {r.revenue.toLocaleString()}
                          </strong>
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>

          {/* Best vs Least Selling Flavours + Plain vs Toppings */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <div className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm">
              <h3 className="font-bold text-sm text-emerald-700 mb-3">Best-Selling Flavours</h3>
              <div className="space-y-2 text-xs">
                {data.bestSellingFlavours.map((f: any) => (
                  <div key={f.flavour_id} className="flex justify-between">
                    <span className="font-medium">{f.flavour_name}</span>
                    <span>
                      {f.quantity_sold} sold • <strong>KSh {f.revenue.toLocaleString()}</strong>
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm">
              <h3 className="font-bold text-sm text-amber-800 mb-3">Least-Selling Flavours</h3>
              <div className="space-y-2 text-xs">
                {data.leastSellingFlavours.map((f: any) => (
                  <div key={f.flavour_id} className="flex justify-between">
                    <span className="font-medium">{f.flavour_name}</span>
                    <span>
                      {f.quantity_sold} sold • <strong>KSh {f.revenue.toLocaleString()}</strong>
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm">
              <h3 className="font-bold text-sm text-kilifi-chocolate mb-3">
                Plain vs With Toppings
              </h3>
              <div className="space-y-2 text-xs">
                {data.plainVsToppings.length === 0 ? (
                  <p className="text-kilifi-chocolate-soft">No data yet.</p>
                ) : (
                  data.plainVsToppings.map((v: any) => (
                    <div key={v.variant} className="flex justify-between">
                      <span className="font-semibold">{v.variant}</span>
                      <span>
                        {v.quantity_sold} units •{' '}
                        <strong className="text-kilifi-pink">
                          KSh {v.revenue.toLocaleString()}
                        </strong>
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>

          {/* Cashier & Payment Breakdown */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm">
              <h3 className="font-bold text-sm text-kilifi-chocolate mb-3">Sales per Cashier</h3>
              <div className="space-y-2 text-xs">
                {data.salesPerCashier.map((c: any) => (
                  <div
                    key={c.cashier_id}
                    className="flex justify-between border-b border-kilifi-cream-border/60 pb-1.5"
                  >
                    <span className="font-medium">
                      {c.cashier_name} ({c.username})
                    </span>
                    <span>
                      {c.orders} orders • <strong>KSh {c.revenue.toLocaleString()}</strong>
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm">
              <h3 className="font-bold text-sm text-kilifi-chocolate mb-3">
                Payment Method Breakdown
              </h3>
              <div className="space-y-2 text-xs">
                {data.paymentBreakdown.length === 0 ? (
                  <p className="text-kilifi-chocolate-soft">No payments recorded.</p>
                ) : (
                  data.paymentBreakdown.map((p: any, idx: number) => (
                    <div
                      key={idx}
                      className="flex justify-between border-b border-kilifi-cream-border/60 pb-1.5"
                    >
                      <span className="font-semibold">
                        {p.method} ({p.status})
                      </span>
                      <span>
                        {p.count} txns • <strong>KSh {p.total_amount.toLocaleString()}</strong>
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>

          {/* Revenue per Product & Full Flavour Table */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm overflow-x-auto">
              <h3 className="font-bold text-sm text-kilifi-chocolate mb-3">Revenue per Product</h3>
              <table className="w-full text-left text-xs">
                <thead className="border-b border-kilifi-cream-border text-kilifi-chocolate-soft">
                  <tr>
                    <th className="py-2">Product</th>
                    <th className="py-2">Category</th>
                    <th className="py-2 text-right">Qty</th>
                    <th className="py-2 text-right">Revenue</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-kilifi-cream-border/50">
                  {data.revenuePerProduct.map((p: any, idx: number) => (
                    <tr key={idx}>
                      <td className="py-2 font-medium">{p.product_name}</td>
                      <td className="py-2 text-kilifi-chocolate-soft">{p.category_name}</td>
                      <td className="py-2 text-right">{p.quantity_sold}</td>
                      <td className="py-2 text-right font-semibold">
                        KSh {p.revenue.toLocaleString()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm overflow-x-auto">
              <h3 className="font-bold text-sm text-kilifi-chocolate mb-3">
                All Flavours Performance
              </h3>
              <table className="w-full text-left text-xs">
                <thead className="border-b border-kilifi-cream-border text-kilifi-chocolate-soft">
                  <tr>
                    <th className="py-2">Flavour</th>
                    <th className="py-2 text-right">Quantity Sold</th>
                    <th className="py-2 text-right">Revenue</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-kilifi-cream-border/50">
                  {data.flavourPerformance.map((f: any) => (
                    <tr key={f.flavour_id}>
                      <td className="py-2 font-medium">{f.flavour_name}</td>
                      <td className="py-2 text-right">{f.quantity_sold}</td>
                      <td className="py-2 text-right font-semibold">
                        KSh {f.revenue.toLocaleString()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
