import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Expand, RefreshCw, X } from 'lucide-react';
import { usePublicMenu, resolveProductImageUrl } from '../services/publicMenuApi';
import { StaleMenuBanner } from '../components/StaleMenuBanner';
import { ImageLightbox } from '../components/ImageLightbox';
import { SHOP_INFO } from '../config/shopInfo';

const BRAND_ARTWORK: Array<{
  src: string;
  title: string;
  caption: string;
  alt: string;
  aspect: string;
}> = [
  {
    src: '/images/brand/banner-supporting-local.jpg',
    title: 'Life is Better with Ice Cream',
    caption: 'Thank you for supporting local in Kilifi.',
    alt: 'Life is Better with Ice Cream, Thank you for Supporting Local banner',
    aspect: 'aspect-[830/447]',
  },
  {
    src: '/images/brand/banner-one-scoop-away.jpg',
    title: 'Happiness is Just One Scoop Away',
    caption: 'Sweet Moments, Sweet Memories.',
    alt: 'Happiness is Just One Scoop Away promotional banner',
    aspect: 'aspect-[828/461]',
  },
  {
    src: '/images/brand/banner-good-day-ice-cream.jpg',
    title: 'Every Day is a Good Day for Ice Cream',
    caption: 'Scoop. Smile. Repeat.',
    alt: 'Every Day is a Good Day for Ice Cream neon banner',
    aspect: 'aspect-[822/461]',
  },
  {
    src: '/images/brand/banner-cool-treats-good-vibes.jpg',
    title: 'Cool Treats, Good Vibes',
    caption: 'Made with Love in every cup, cone, and milkshake.',
    alt: 'Cool Treats Good Vibes promotional banner',
    aspect: 'aspect-[832/468]',
  },
  {
    src: '/images/brand/showcase-cone-life-is-better.jpg',
    title: 'Waffle Cones',
    caption: 'Life is better with Ice Cream.',
    alt: 'Coastal waffle cone showcase: Life is better with Ice Cream',
    aspect: 'aspect-square',
  },
  {
    src: '/images/brand/showcase-milkshake-creamy.jpg',
    title: 'Milkshakes',
    caption: 'Creamy, Dreamy, Yummy.',
    alt: 'Coastal milkshake showcase: Creamy Dreamy Yummy',
    aspect: 'aspect-square',
  },
  {
    src: '/images/brand/showcase-sundae-sweetheart.jpg',
    title: 'Sundaes',
    caption: 'Sundae Sweet Heart.',
    alt: 'Coastal sundae showcase: Sundae Sweet Heart',
    aspect: 'aspect-square',
  },
  {
    src: '/images/brand/showcase-bowl-made-with-love.jpg',
    title: 'Scoop Bowls',
    caption: 'Made with Love.',
    alt: 'Coastal scoop bowl showcase: Made with Love',
    aspect: 'aspect-square',
  },
  {
    src: '/images/brand/sticker-scoop-smile-repeat.jpg',
    title: 'Scoop. Smile. Repeat.',
    caption: 'Scoops of Happiness, Sweet Memories.',
    alt: 'Scoop Smile Repeat sticker',
    aspect: 'aspect-[326/306]',
  },
  {
    src: '/images/brand/sticker-happiness-scoop-away.jpg',
    title: 'Happiness is a Scoop Away',
    caption: 'Classic scoops and rich chocolate.',
    alt: 'Happiness is a Scoop Away sticker',
    aspect: 'aspect-[326/306]',
  },
  {
    src: '/images/brand/sticker-fresh-creamy-delicious.jpg',
    title: 'Fresh, Creamy, Delicious Every Time',
    caption: 'Sweet Memories in every cup.',
    alt: 'Fresh Creamy Delicious Every Time sticker',
    aspect: 'aspect-[326/306]',
  },
  {
    src: '/images/brand/sticker-made-with-love.jpg',
    title: 'Made with Love, Served with a Smile',
    caption: 'Scoops of Happiness, Sweet Memories.',
    alt: 'Made with Love Served with a Smile sticker',
    aspect: 'aspect-[326/306]',
  },
  {
    src: '/images/brand/sticker-cool-treats-happy-hearts.jpg',
    title: 'Cool Treats, Happy Hearts',
    caption: 'Sweet Memories.',
    alt: 'Cool Treats Happy Hearts sticker',
    aspect: 'aspect-[326/306]',
  },
  {
    src: '/images/brand/sticker-happy-moments.jpg',
    title: 'We Create Happy Moments',
    caption: "We don't just serve ice cream, we create happy moments!",
    alt: "We don't just serve ice cream, we create happy moments sticker",
    aspect: 'aspect-[326/306]',
  },
];

const TRIBUTE_POSTER = {
  src: '/images/brand/tribute-beloved-daughter.jpg',
  title: 'In Honour of our Beloved Daughter',
  caption: 'Creamy, Delicious, Made for You. Made with Love at ICE CREAM SHOP KILIFI.',
  alt: 'ICE CREAM SHOP KILIFI tribute poster: In Honour of our Beloved Daughter',
};

const REAL_SHOP_PHOTOS: Array<{
  src: string;
  title: string;
  caption: string;
  alt: string;
  aspect: string;
}> = [
  {
    src: '/images/shop/signature-feast-tray.jpg',
    title: 'Signature Feast Tray',
    caption: 'Banana Split, loaded wafer sundae bowl, and tall sundae glass served fresh.',
    alt: 'Banana Split, loaded sundae bowl, and tall sundae glass on an orange serving tray at ICE CREAM SHOP KILIFI',
    aspect: 'aspect-[3/4]',
  },
  {
    src: '/images/shop/shop-interior-scoops.jpg',
    title: 'Freshly Scooped in Our Shop',
    caption: 'Strawberry ripple and chocolate chip scoops inside our Kilifi parlour.',
    alt: 'Hand-held twin plates of ice cream scoops inside ICE CREAM SHOP KILIFI',
    aspect: 'aspect-[3/4]',
  },
  {
    src: '/images/shop/banana-split-special.jpg',
    title: 'Classic Banana Split',
    caption: 'Fresh banana, pink and vanilla scoops, wafers, sprinkles, and caramel drizzle.',
    alt: 'Banana Split topped with biscuits, sprinkles, and caramel drizzle',
    aspect: 'aspect-[3/4]',
  },
  {
    src: '/images/shop/marble-table-frangipani-bowls.jpg',
    title: 'Coastal Marble Table Scoops',
    caption: 'Blueberry swirl and mango-vanilla scoop bowls served at our marble tables.',
    alt: 'Two glass bowls of ice cream scoops with a white frangipani flower on a marble table',
    aspect: 'aspect-[3/4]',
  },
  {
    src: '/images/shop/chocolate-bowl-and-milkshake.jpg',
    title: 'Chocolate Scoops & Milkshake',
    caption: 'Rich dark chocolate scoops paired with a tall creamy milkshake.',
    alt: 'Dark chocolate double-scoop bowl and tall creamy milkshake with sprinkles',
    aspect: 'aspect-[3/4]',
  },
  {
    src: '/images/shop/twin-parfait-glasses.jpg',
    title: 'Twin Layered Parfaits',
    caption: 'Layered blueberry and mango sundae parfaits in tall glass cones.',
    alt: 'Two tall glass parfait cups layered with blueberry and mango ice cream',
    aspect: 'aspect-[3/4]',
  },
  {
    src: '/images/shop/chocolate-milkshake-glass.jpg',
    title: 'Chocolate Fountain Milkshake',
    caption: 'Thick blended chocolate milkshake with chocolate syrup swirl.',
    alt: 'Tall glass chocolate milkshake with chocolate drizzle and straw',
    aspect: 'aspect-[3/4]',
  },
  {
    src: '/images/shop/vanilla-and-wafer-sundae-bowls.jpg',
    title: 'Vanilla & Wafer Sundae Duo',
    caption: 'Loaded wafer-and-sprinkle sundae alongside classic vanilla scoops.',
    alt: 'Two glass sundae bowls featuring vanilla scoops, wafers, and sprinkles',
    aspect: 'aspect-[3/4]',
  },
  {
    src: '/images/shop/strawberry-sundae-bowls.jpg',
    title: 'Strawberry Sundae Bowls',
    caption: 'Pink strawberry scoops garnished with wafers, biscuits, and sprinkles.',
    alt: 'Two strawberry ice cream sundae bowls with wafers and sprinkles',
    aspect: 'aspect-[3/4]',
  },
  {
    src: '/images/shop/pistachio-and-mango-bowls.jpg',
    title: 'Pistachio & Mango Sundaes',
    caption: 'Pistachio and mango scoops topped with crisp wafers and caramel.',
    alt: 'Pistachio and mango ice cream sundae bowls with wafer biscuits',
    aspect: 'aspect-[3/4]',
  },
  {
    src: '/images/shop/mango-parfait-glass.jpg',
    title: 'Golden Mango Parfait',
    caption: 'Tall mango parfait topped with a generous scoop in-shop.',
    alt: 'Tall glass golden mango ice cream parfait on a marble table',
    aspect: 'aspect-[3/4]',
  },
  {
    src: '/images/shop/tri-flavour-sundae-bowl.jpg',
    title: 'Tri-Flavour Sundae Bowl',
    caption: 'Mango, strawberry, and berry scoops with wafers and white chocolate pearls.',
    alt: 'Three-flavour ice cream sundae bowl with wafers and white chocolate pearls',
    aspect: 'aspect-[3/4]',
  },
  {
    src: '/images/shop/berry-wafer-sundae-bowl.jpg',
    title: 'Berry & Wafer Sundae',
    caption: 'Three scoops drizzled with strawberry syrup, wafers, and biscuit.',
    alt: 'Berry and wafer sundae bowl on marble table',
    aspect: 'aspect-[3/4]',
  },
];

const ALL_ARTWORK_VIEWER_ITEMS = [
  { ...TRIBUTE_POSTER, aspect: 'aspect-[4/5]' },
  ...BRAND_ARTWORK,
];

export function GalleryPage() {
  const { data, loading, error, isStaleFallback, refresh } = usePublicMenu();
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [viewer, setViewer] = useState<{ items: typeof ALL_ARTWORK_VIEWER_ITEMS; index: number } | null>(null);
  const artworkCloseRef = useRef<HTMLButtonElement | null>(null);
  const artworkTriggerRef = useRef<HTMLElement | null>(null);
  const products = data?.products ?? [];

  useEffect(() => {
    if (!viewer) {
      if (artworkTriggerRef.current) {
        artworkTriggerRef.current.focus();
        artworkTriggerRef.current = null;
      }
      return;
    }

    if (!artworkTriggerRef.current && document.activeElement instanceof HTMLElement) {
      artworkTriggerRef.current = document.activeElement;
    }
    requestAnimationFrame(() => {
      artworkCloseRef.current?.focus();
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setViewer(null);
      else if (e.key === 'ArrowLeft') {
        setViewer((v) => (v ? { ...v, index: (v.index - 1 + v.items.length) % v.items.length } : null));
      } else if (e.key === 'ArrowRight') {
        setViewer((v) => (v ? { ...v, index: (v.index + 1) % v.items.length } : null));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [viewer]);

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
                  decoding="async"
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

      <section className="pt-8 border-t border-kilifi-cream-border space-y-6" aria-labelledby="in-shop-photos-heading">
        <div className="space-y-1.5">
          <p className="text-xs font-bold uppercase tracking-wider text-kilifi-pink">Authentic Parlour Photography</p>
          <h2 id="in-shop-photos-heading" className="font-display text-2xl sm:text-3xl font-bold text-kilifi-chocolate">
            Real In-Shop Moments
          </h2>
          <p className="text-sm text-kilifi-chocolate-soft">
            Freshly scooped sundaes, banana splits, parfaits, and milkshakes served inside {SHOP_INFO.businessName}.
          </p>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4 sm:gap-5">
          {REAL_SHOP_PHOTOS.map((photo, idx) => (
            <button
              key={photo.src}
              type="button"
              onClick={() => setViewer({ items: REAL_SHOP_PHOTOS, index: idx })}
              className="group text-left rounded-[1.5rem_0.5rem_1.5rem_0.5rem] bg-white border border-kilifi-cream-border overflow-hidden shadow-sm hover:shadow-md transition-all focus:outline-none focus:ring-2 focus:ring-kilifi-pink flex flex-col"
            >
              <div className="aspect-[3/4] w-full bg-kilifi-cream-warm overflow-hidden relative">
                <img
                  src={photo.src}
                  alt={photo.alt}
                  width={720}
                  height={960}
                  loading="lazy"
                  decoding="async"
                  className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                />
                <span className="absolute bottom-2.5 right-2.5 p-1.5 rounded-full bg-white/90 text-kilifi-chocolate opacity-0 group-hover:opacity-100 transition-opacity shadow-sm">
                  <Expand className="h-3.5 w-3.5" />
                </span>
              </div>
              <div className="p-3 space-y-0.5">
                <p className="font-display text-sm font-bold text-kilifi-chocolate truncate">{photo.title}</p>
                <p className="text-xs text-kilifi-chocolate-soft line-clamp-2">{photo.caption}</p>
              </div>
            </button>
          ))}
        </div>
      </section>

      <section className="pt-8 border-t border-kilifi-cream-border space-y-8" aria-labelledby="brand-artwork-heading">
        <div className="space-y-1.5">
          <p className="text-xs font-bold uppercase tracking-wider text-kilifi-pink">Promotional &amp; Brand Collection</p>
          <h2 id="brand-artwork-heading" className="font-display text-2xl sm:text-3xl font-bold text-kilifi-chocolate">
            Brand Artwork &amp; Posters
          </h2>
          <p className="text-sm text-kilifi-chocolate-soft">
            Promotional posters, slogans, and coastal artwork celebrating {SHOP_INFO.businessName}.
          </p>
        </div>

        <div className="rounded-3xl bg-white border border-kilifi-cream-border p-5 sm:p-7 shadow-sm">
          <div className="grid grid-cols-1 md:grid-cols-12 gap-6 items-center">
            <div className="md:col-span-5">
              <button
                type="button"
                onClick={() => setViewer({ items: ALL_ARTWORK_VIEWER_ITEMS, index: 0 })}
                className="group relative w-full rounded-2xl overflow-hidden border border-kilifi-cream-border bg-kilifi-cream-warm focus:outline-none focus:ring-2 focus:ring-kilifi-pink"
              >
                <img
                  src={TRIBUTE_POSTER.src}
                  alt={TRIBUTE_POSTER.alt}
                  width={768}
                  height={960}
                  loading="lazy"
                  decoding="async"
                  className="w-full h-auto object-contain group-hover:scale-[1.02] transition-transform duration-300"
                />
                <span className="sr-only">Open full-size tribute poster</span>
              </button>
            </div>
            <div className="md:col-span-7 space-y-3">
              <span className="inline-block px-3 py-1 rounded-full bg-kilifi-pink-light text-kilifi-pink text-xs font-bold">
                Dedicated Brand Poster
              </span>
              <h3 className="font-display text-2xl font-bold text-kilifi-chocolate">
                {TRIBUTE_POSTER.title}
              </h3>
              <p className="text-sm text-kilifi-chocolate-soft leading-relaxed">
                {TRIBUTE_POSTER.caption}
              </p>
              <button
                type="button"
                onClick={() => setViewer({ items: ALL_ARTWORK_VIEWER_ITEMS, index: 0 })}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-full border border-kilifi-cream-border bg-kilifi-cream-warm hover:bg-kilifi-pink-light text-xs font-semibold text-kilifi-chocolate transition-colors"
              >
                <Expand className="h-3.5 w-3.5 text-kilifi-pink" />
                View Poster
              </button>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
          {BRAND_ARTWORK.map((item, idx) => (
            <button
              key={item.src}
              type="button"
              onClick={() => setViewer({ items: ALL_ARTWORK_VIEWER_ITEMS, index: idx + 1 })}
              className="group text-left rounded-2xl bg-white border border-kilifi-cream-border overflow-hidden shadow-sm hover:shadow-md transition-all focus:outline-none focus:ring-2 focus:ring-kilifi-pink flex flex-col"
            >
              <div className={`${item.aspect} w-full bg-kilifi-cream-warm overflow-hidden relative`}>
                <img
                  src={item.src}
                  alt={item.alt}
                  loading="lazy"
                  decoding="async"
                  className="w-full h-full object-contain group-hover:scale-[1.03] transition-transform duration-300"
                />
                <span className="absolute bottom-2.5 right-2.5 p-1.5 rounded-full bg-white/90 text-kilifi-chocolate opacity-0 group-hover:opacity-100 transition-opacity shadow-sm">
                  <Expand className="h-3.5 w-3.5" />
                </span>
              </div>
              <div className="p-4 space-y-1">
                <p className="font-display text-base font-bold text-kilifi-chocolate">{item.title}</p>
                <p className="text-xs text-kilifi-chocolate-soft">{item.caption}</p>
              </div>
            </button>
          ))}
        </div>
      </section>

      {viewer && viewer.items[viewer.index] && (
        <div
          className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label={viewer.items[viewer.index].title}
          onClick={() => setViewer(null)}
        >
          <div
            className="relative max-w-4xl w-full bg-white rounded-3xl overflow-hidden shadow-2xl border border-kilifi-cream-border"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              ref={artworkCloseRef}
              type="button"
              onClick={() => setViewer(null)}
              aria-label="Close artwork preview"
              className="absolute top-3 right-3 z-10 p-2 rounded-full bg-white/95 text-kilifi-chocolate hover:bg-kilifi-pink hover:text-white shadow transition-colors"
            >
              <X className="h-5 w-5" />
            </button>
            <div className="bg-kilifi-cream-warm flex items-center justify-center max-h-[75vh] p-3 sm:p-5">
              <img
                src={viewer.items[viewer.index].src}
                alt={viewer.items[viewer.index].alt}
                className="max-h-[68vh] w-auto max-w-full object-contain rounded-xl"
              />
            </div>
            <div className="p-4 sm:p-5 flex items-center justify-between gap-4 bg-white">
              <div>
                <h3 className="font-display text-lg font-bold text-kilifi-chocolate">
                  {viewer.items[viewer.index].title}
                </h3>
                <p className="text-xs text-kilifi-chocolate-soft">
                  {viewer.items[viewer.index].caption}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  aria-label="Previous artwork"
                  onClick={() =>
                    setViewer((v) =>
                      v ? { ...v, index: (v.index - 1 + v.items.length) % v.items.length } : null
                    )
                  }
                  className="p-2 rounded-full border border-kilifi-cream-border hover:bg-kilifi-cream-warm text-kilifi-chocolate"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  aria-label="Next artwork"
                  onClick={() =>
                    setViewer((v) => (v ? { ...v, index: (v.index + 1) % v.items.length } : null))
                  }
                  className="p-2 rounded-full border border-kilifi-cream-border hover:bg-kilifi-cream-warm text-kilifi-chocolate"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
