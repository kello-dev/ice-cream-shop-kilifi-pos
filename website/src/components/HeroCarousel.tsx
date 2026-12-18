import { useCallback, useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';

export interface HeroSlide {
  src: string;
  alt: string;
  label: string;
}

const HERO_SLIDES: HeroSlide[] = [
  {
    src: '/images/shop/signature-feast-tray.jpg',
    alt: 'Freshly served Banana Split, loaded sundae bowl, and tall sundae glass at ICE CREAM SHOP KILIFI',
    label: 'Signature Feast Tray',
  },
  {
    src: '/images/shop/banana-split-special.jpg',
    alt: 'Classic Banana Split with pink and vanilla scoops, wafers, sprinkles, and caramel drizzle',
    label: 'Classic Banana Split',
  },
  {
    src: '/images/shop/marble-table-frangipani-bowls.jpg',
    alt: 'Blueberry swirl and mango-vanilla scoop bowls served with a white frangipani flower',
    label: 'Coastal Marble Table Scoops',
  },
  {
    src: '/images/shop/chocolate-bowl-and-milkshake.jpg',
    alt: 'Rich dark chocolate double-scoop bowl paired with a tall creamy milkshake',
    label: 'Chocolate Scoops & Milkshake',
  },
  {
    src: '/images/shop/shop-interior-scoops.jpg',
    alt: 'Handcrafted strawberry ripple and chocolate chip scoops served inside ICE CREAM SHOP KILIFI',
    label: 'Freshly Scooped in Kilifi',
  },
];

const ROTATE_INTERVAL_MS = 3000;

export function HeroCarousel() {
  const [activeIndex, setActiveIndex] = useState(0);
  const [isHovered, setIsHovered] = useState(false);
  const [isFocused, setIsFocused] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return false;
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = (e: MediaQueryListEvent) => setReducedMotion(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const goPrev = useCallback(() => {
    setActiveIndex((i) => (i - 1 + HERO_SLIDES.length) % HERO_SLIDES.length);
  }, []);

  const goNext = useCallback(() => {
    setActiveIndex((i) => (i + 1) % HERO_SLIDES.length);
  }, []);

  useEffect(() => {
    if (reducedMotion || isHovered || isFocused) return;
    const timer = window.setTimeout(goNext, ROTATE_INTERVAL_MS);
    return () => window.clearTimeout(timer);
  }, [reducedMotion, isHovered, isFocused, activeIndex, goNext]);

  const currentSlide = HERO_SLIDES[activeIndex];

  return (
    <div
      role="region"
      aria-roledescription="carousel"
      aria-label="Featured ICE CREAM SHOP KILIFI photographs"
      tabIndex={0}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      onFocusCapture={() => setIsFocused(true)}
      onBlurCapture={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setIsFocused(false);
        }
      }}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          goPrev();
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          goNext();
        }
      }}
      className="kilifi-logo-entrance relative rounded-[2rem_0.75rem_2rem_0.75rem] border-2 border-white shadow-xl overflow-hidden bg-white aspect-[4/3] sm:aspect-[3/4] max-h-[420px] w-full focus:outline-none focus:ring-2 focus:ring-kilifi-pink"
    >
      {HERO_SLIDES.map((slide, idx) => {
        const isActive = idx === activeIndex;
        return (
          <img
            key={slide.src}
            src={slide.src}
            alt={slide.alt}
            width={720}
            height={960}
            loading={idx === 0 ? 'eager' : 'lazy'}
            fetchPriority={idx === 0 ? 'high' : 'auto'}
            decoding="async"
            aria-hidden={!isActive}
            className={`absolute inset-0 w-full h-full object-cover transition-opacity duration-700 ease-in-out motion-reduce:transition-none ${
              isActive ? 'opacity-100 z-0' : 'opacity-0 pointer-events-none z-0'
            }`}
          />
        );
      })}

      <button
        type="button"
        onClick={goPrev}
        aria-label="Previous photo"
        className="absolute left-2.5 top-1/2 -translate-y-1/2 z-10 w-8 h-8 sm:w-9 sm:h-9 rounded-full bg-white/85 hover:bg-white text-kilifi-chocolate shadow-md flex items-center justify-center transition-colors focus:outline-none focus:ring-2 focus:ring-kilifi-pink"
      >
        <ChevronLeft className="h-4 w-4 sm:h-5 sm:w-5" />
      </button>

      <button
        type="button"
        onClick={goNext}
        aria-label="Next photo"
        className="absolute right-2.5 top-1/2 -translate-y-1/2 z-10 w-8 h-8 sm:w-9 sm:h-9 rounded-full bg-white/85 hover:bg-white text-kilifi-chocolate shadow-md flex items-center justify-center transition-colors focus:outline-none focus:ring-2 focus:ring-kilifi-pink"
      >
        <ChevronRight className="h-4 w-4 sm:h-5 sm:w-5" />
      </button>

      <div className="absolute inset-x-0 bottom-0 z-10 bg-gradient-to-t from-black/75 via-black/30 to-transparent px-4 pt-6 pb-3 flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-semibold text-white truncate">{currentSlide.label}</p>
          <p className="text-[10px] text-white/80">Freshly Served in Kilifi</p>
        </div>

        <div className="flex items-center gap-1.5 shrink-0" role="group" aria-label="Choose a photo">
          {HERO_SLIDES.map((slide, idx) => {
            const active = idx === activeIndex;
            return (
              <button
                key={slide.src}
                type="button"
                onClick={() => setActiveIndex(idx)}
                aria-label={`Show photo ${idx + 1} of ${HERO_SLIDES.length}: ${slide.label}`}
                aria-current={active ? 'true' : undefined}
                className={`h-2 rounded-full transition-all motion-reduce:transition-none focus:outline-none focus:ring-2 focus:ring-white ${
                  active ? 'w-5 bg-kilifi-pink' : 'w-2 bg-white/70 hover:bg-white'
                }`}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}
