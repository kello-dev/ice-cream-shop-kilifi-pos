import { useMemo, useState } from 'react';
import { MessageCircle, RefreshCw, Search, Sparkles } from 'lucide-react';
import { PublicProduct } from '../types/menu';
import { usePublicMenu, resolveProductImageUrl } from '../services/publicMenuApi';
import { getProductSellingOptions } from '../utils/sellingOptions';
import { StaleMenuBanner } from '../components/StaleMenuBanner';
import { OrderModal } from '../components/OrderModal';
import { SHOP_INFO } from '../config/shopInfo';

export function MenuPage() {
  const { data, loading, error, isStaleFallback, refresh } = usePublicMenu();
  const [selectedCategory, setSelectedCategory] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [orderProduct, setOrderProduct] = useState<PublicProduct | null>(null);

  const filteredProducts = useMemo(() => {
    if (!data) return [];
    const q = searchQuery.trim().toLowerCase();
    return data.products.filter((p) => {
      if (selectedCategory !== 'ALL' && p.category_id !== selectedCategory) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.category_name.toLowerCase().includes(q) ||
        (p.description && p.description.toLowerCase().includes(q)) ||
        (p.flavour_name && p.flavour_name.toLowerCase().includes(q))
      );
    });
  }, [data, selectedCategory, searchQuery]);

  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 py-8 sm:py-12 space-y-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-3xl sm:text-4xl font-bold text-kilifi-chocolate">Our Menu</h1>
          <p className="text-sm text-kilifi-chocolate-soft mt-1">
            Current offerings and selling prices from {SHOP_INFO.businessName}.
          </p>
          <p className="text-sm font-medium text-kilifi-pink mt-1.5">
            Fresh, creamy, delicious every time. Happiness is just one scoop away!
          </p>
        </div>
        <button
          type="button"
          onClick={refresh}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-full border border-kilifi-cream-border bg-white text-sm font-semibold hover:bg-kilifi-cream-warm"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
          Refresh Menu
        </button>
      </div>

      <StaleMenuBanner isStaleFallback={isStaleFallback} error={error} onRetry={refresh} />

      {data && data.flavours.length > 0 && (
        <div className="rounded-2xl bg-kilifi-cream-warm border border-kilifi-cream-border p-4 space-y-2">
          <p className="text-xs font-bold uppercase tracking-wide text-kilifi-pink flex items-center gap-1.5">
            <Sparkles className="h-3.5 w-3.5" />
            Available Scoop Flavours
          </p>
          <div className="flex flex-wrap gap-2">
            {data.flavours.map((f) => (
              <span
                key={f.id}
                className="px-3 py-1 rounded-full bg-white border border-kilifi-cream-border text-xs font-medium text-kilifi-chocolate"
              >
                {f.name}
              </span>
            ))}
          </div>
        </div>
      )}

      <div className="flex flex-col sm:flex-row gap-3 sm:items-center justify-between">
        <div className="flex flex-wrap gap-2" role="group" aria-label="Menu categories">
          <button
            type="button"
            aria-pressed={selectedCategory === 'ALL'}
            onClick={() => setSelectedCategory('ALL')}
            className={`px-4 py-2 rounded-full text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kilifi-pink ${
              selectedCategory === 'ALL'
                ? 'bg-kilifi-pink text-white'
                : 'bg-white border border-kilifi-cream-border text-kilifi-chocolate hover:bg-kilifi-cream-warm'
            }`}
          >
            All Categories
          </button>
          {(data?.categories ?? []).map((cat) => (
            <button
              key={cat.id}
              type="button"
              aria-pressed={selectedCategory === cat.id}
              onClick={() => setSelectedCategory(cat.id)}
              className={`px-4 py-2 rounded-full text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kilifi-pink ${
                selectedCategory === cat.id
                  ? 'bg-kilifi-pink text-white'
                  : 'bg-white border border-kilifi-cream-border text-kilifi-chocolate hover:bg-kilifi-cream-warm'
              }`}
            >
              {cat.name}
            </button>
          ))}
        </div>

        <div className="relative w-full sm:w-64">
          <Search className="h-4 w-4 text-kilifi-chocolate-soft absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search menu..."
            aria-label="Search menu"
            className="w-full pl-9 pr-4 py-2 rounded-full border border-kilifi-cream-border bg-white text-sm text-kilifi-chocolate focus:outline-none focus:ring-2 focus:ring-kilifi-pink/40"
          />
        </div>
      </div>

      {loading && !data && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
          {[1, 2, 3, 4, 5, 6].map((n) => (
            <div
              key={n}
              className="h-80 rounded-2xl bg-kilifi-cream-warm border border-kilifi-cream-border animate-pulse"
            />
          ))}
        </div>
      )}

      {data && filteredProducts.length === 0 && (
        <div className="rounded-2xl bg-white border border-kilifi-cream-border p-8 text-center text-sm text-kilifi-chocolate-soft">
          No menu items match your current filter.
        </div>
      )}

      {filteredProducts.length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
          {filteredProducts.map((product) => {
            const options = getProductSellingOptions(product);
            return (
              <article
                key={product.id}
                className="group rounded-[1.5rem_0.5rem_1.5rem_0.5rem] bg-white border border-kilifi-cream-border overflow-hidden shadow-sm hover:shadow-lg hover:-translate-y-1 hover:border-kilifi-pink/40 transition-all duration-300 flex flex-col"
              >
                <div className="aspect-[4/3] bg-kilifi-cream-warm overflow-hidden relative">
                  <img
                    src={resolveProductImageUrl(product.image_url)}
                    onError={(e) => {
                      e.currentTarget.src = '/logo.svg';
                    }}
                    alt={product.name}
                    loading="lazy"
                    decoding="async"
                    className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-500 motion-reduce:transform-none"
                  />
                  {!product.in_stock && (
                    <span className="absolute top-3 left-3 px-2.5 py-1 rounded-full bg-kilifi-chocolate/85 text-white text-[11px] font-semibold">
                      Check Availability
                    </span>
                  )}
                </div>

                <div className="p-5 flex-1 flex flex-col justify-between gap-4">
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold uppercase tracking-wide text-kilifi-pink">
                        {product.category_name}
                      </span>
                      {product.flavour_name && (
                        <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-kilifi-cream-warm text-kilifi-chocolate-soft">
                          {product.flavour_name}
                        </span>
                      )}
                    </div>
                    <h2 className="font-display text-xl font-bold text-kilifi-chocolate">{product.name}</h2>
                    {product.description && (
                      <p className="text-xs text-kilifi-chocolate-soft leading-relaxed border-l-2 border-kilifi-pink/60 pl-2.5 bg-kilifi-cream-warm/50 py-1 rounded-r-lg">
                        {product.description}
                      </p>
                    )}
                    {product.requires_flavour && !product.flavour_name && (
                      <p className="text-xs text-kilifi-chocolate-soft italic">
                        Choice of available flavours
                      </p>
                    )}
                  </div>

                  <div className="mt-auto space-y-3 pt-2">
                    <div className="flex flex-wrap gap-1.5">
                      {options.map((opt) => (
                        <span
                          key={opt.id}
                          className="inline-flex items-center px-3 py-1 rounded-full bg-kilifi-cream-warm border border-kilifi-cream-border text-xs font-bold text-kilifi-chocolate"
                        >
                          {options.length > 1 ? `${opt.label}: ` : ''}KSh {opt.price.toLocaleString()}
                        </span>
                      ))}
                    </div>

                    <button
                      type="button"
                      onClick={() => setOrderProduct(product)}
                      className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-full bg-kilifi-pink hover:bg-kilifi-pink-dark text-white text-xs font-semibold transition-colors"
                    >
                      <MessageCircle className="h-3.5 w-3.5" />
                      Order on WhatsApp
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <OrderModal
        product={orderProduct}
        flavours={data?.flavours ?? []}
        onClose={() => setOrderProduct(null)}
      />
    </div>
  );
}
