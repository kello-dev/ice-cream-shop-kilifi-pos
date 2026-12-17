import { useState } from 'react';
import { Expand, RefreshCw } from 'lucide-react';
import { usePublicMenu, resolveProductImageUrl } from '../services/publicMenuApi';
import { StaleMenuBanner } from '../components/StaleMenuBanner';
import { ImageLightbox } from '../components/ImageLightbox';
import { SHOP_INFO } from '../config/shopInfo';

export function GalleryPage() {
  const { data, loading, error, isStaleFallback, refresh } = usePublicMenu();
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const products = data?.products ?? [];

  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 py-8 sm:py-12 space-y-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-3xl sm:text-4xl font-bold text-kilifi-chocolate">Gallery</h1>
          <p className="text-sm text-kilifi-chocolate-soft mt-1">
            Real product photography directly from the {SHOP_INFO.businessName} catalogue.
          </p>
        </div>
        <button
          type="button"
          onClick={refresh}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-full border border-kilifi-cream-border bg-white text-sm font-semibold hover:bg-kilifi-cream-warm"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      <StaleMenuBanner isStaleFallback={isStaleFallback} error={error} onRetry={refresh} />

      {loading && !data && (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
          {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
            <div
              key={n}
              className="aspect-square rounded-2xl bg-kilifi-cream-warm border border-kilifi-cream-border animate-pulse"
            />
          ))}
        </div>
      )}

      {data && products.length === 0 && (
        <div className="rounded-2xl bg-white border border-kilifi-cream-border p-8 text-center text-sm text-kilifi-chocolate-soft">
          No gallery items are currently available.
        </div>
      )}

      {products.length > 0 && (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4 sm:gap-5">
          {products.map((product, index) => (
            <button
              key={product.id}
              type="button"
              onClick={() => setLightboxIndex(index)}
              className="group text-left rounded-2xl bg-white border border-kilifi-cream-border overflow-hidden shadow-sm hover:shadow-md transition-all focus:outline-none focus:ring-2 focus:ring-kilifi-pink"
            >
              <div className="aspect-square bg-kilifi-cream-warm relative overflow-hidden">
                <img
                  src={resolveProductImageUrl(product.image_url)}
                  onError={(e) => {
                    e.currentTarget.src = '/logo.svg';
                  }}
                  alt={product.name}
                  loading="lazy"
                  className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                />
                <span className="absolute bottom-2.5 right-2.5 p-1.5 rounded-full bg-white/90 text-kilifi-chocolate opacity-0 group-hover:opacity-100 transition-opacity shadow-sm">
                  <Expand className="h-3.5 w-3.5" />
                </span>
              </div>
              <div className="p-3">
                <p className="font-display text-sm font-bold text-kilifi-chocolate truncate">
                  {product.name}
                </p>
                <p className="text-xs text-kilifi-chocolate-soft truncate">{product.category_name}</p>
              </div>
            </button>
          ))}
        </div>
      )}

      <ImageLightbox
        products={products}
        activeIndex={lightboxIndex}
        onClose={() => setLightboxIndex(null)}
        onNavigate={(next) => setLightboxIndex(next)}
      />
    </div>
  );
}
