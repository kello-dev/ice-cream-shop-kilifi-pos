import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { IceCreamCone, MapPin, Clock, MessageCircle, ArrowRight, Sparkles, Award, Smile, Users } from 'lucide-react';
import { SHOP_INFO } from '../config/shopInfo';
import { PublicProduct } from '../types/menu';
import { usePublicMenu, resolveProductImageUrl } from '../services/publicMenuApi';
import { getProductSellingOptions } from '../utils/sellingOptions';
import { buildWhatsAppOrderUrl } from '../utils/whatsapp';
import { StaleMenuBanner } from '../components/StaleMenuBanner';
import { OrderModal } from '../components/OrderModal';

function RevealOnScroll({
  children,
  delayMs = 0,
  className = '',
}: {
  children: React.ReactNode;
  delayMs?: number;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(() => {
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      return true;
    }
    return false;
  });

  useEffect(() => {
    if (visible) return;
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }

    const checkInOrAboveViewport = () => {
      const rect = el.getBoundingClientRect();
      if (rect.top <= window.innerHeight + 80) {
        setVisible(true);
        return true;
      }
      return false;
    };

    if (checkInOrAboveViewport()) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting) || checkInOrAboveViewport()) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { threshold: 0.05 }
    );
    observer.observe(el);

    const onScroll = () => {
      if (checkInOrAboveViewport()) {
        observer.disconnect();
      }
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      observer.disconnect();
      window.removeEventListener('scroll', onScroll);
    };
  }, [visible]);

  return (
    <div
      ref={ref}
      style={{ transitionDelay: `${delayMs}ms` }}
      className={`transition-all duration-500 ease-out motion-reduce:transition-none motion-reduce:opacity-100 motion-reduce:translate-y-0 ${
        visible ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-4'
      } ${className}`}
    >
      {children}
    </div>
  );
}

export function HomePage() {
  const { data, loading, error, isStaleFallback, refresh } = usePublicMenu();
  const [orderProduct, setOrderProduct] = useState<PublicProduct | null>(null);
  const featured = data?.products.slice(0, 6) ?? [];

  const floatingProducts = (data?.products.filter((p) => p.image_url) ?? []).slice(0, 2);

  const generalWaUrl = buildWhatsAppOrderUrl(
    `Hello ${SHOP_INFO.businessName}. I would like to inquire about your ice cream menu.`
  );

  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 py-8 sm:py-12 space-y-14 overflow-x-hidden">
      <section className="relative overflow-hidden rounded-3xl bg-kilifi-cream-warm border border-kilifi-cream-border p-6 sm:p-12 flex flex-col lg:flex-row items-center gap-8 shadow-sm">
        {/* Tasteful decorative scoops & sprinkles */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -top-12 -right-12 w-52 h-52 rounded-full bg-kilifi-pink-light/60 blur-2xl"
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -bottom-10 -left-10 w-44 h-44 rounded-full bg-kilifi-pink/10 blur-xl"
        />
        <span
          aria-hidden="true"
          className="pointer-events-none hidden sm:block absolute top-6 right-1/3 w-3 h-3 rounded-full bg-kilifi-pink/40"
        />
        <span
          aria-hidden="true"
          className="pointer-events-none hidden sm:block absolute bottom-8 left-1/2 w-2.5 h-2.5 rounded-full bg-kilifi-chocolate/25"
        />

        <div className="relative z-10 flex-1 space-y-5">
          <span className="kilifi-fade-up inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-kilifi-pink-light text-kilifi-pink-dark text-xs font-bold tracking-wide">
            <IceCreamCone className="h-4 w-4" />
            {SHOP_INFO.businessName}
          </span>
          <h1 className="kilifi-fade-up kilifi-delay-1 font-display text-3xl sm:text-5xl font-bold text-kilifi-chocolate leading-tight">
            {SHOP_INFO.tagline}
          </h1>
          <p className="kilifi-fade-up kilifi-delay-2 text-base sm:text-lg text-kilifi-chocolate-soft max-w-xl leading-relaxed">
            Welcome to {SHOP_INFO.businessName}. Enjoy handcrafted scoops, creamy sundaes, refreshing milkshakes, and tropical flavours made fresh for Kilifi.
          </p>
          <div className="kilifi-fade-up kilifi-delay-3 flex flex-wrap gap-3 pt-1">
            <Link
              to="/menu"
              className="inline-flex items-center gap-2 px-6 py-3.5 rounded-full bg-kilifi-pink hover:bg-kilifi-pink-dark text-white font-semibold text-sm transition-all hover:-translate-y-0.5 shadow-sm"
            >
              Explore Our Menu
              <ArrowRight className="h-4 w-4" />
            </Link>
            {generalWaUrl ? (
              <a
                href={generalWaUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-2 px-6 py-3.5 rounded-full bg-[#25D366] hover:bg-[#1EB954] text-white font-semibold text-sm transition-all hover:-translate-y-0.5 shadow-sm"
              >
                <MessageCircle className="h-4 w-4" />
                Order on WhatsApp
              </a>
            ) : (
              <Link
                to="/menu"
                className="inline-flex items-center gap-2 px-6 py-3.5 rounded-full border border-kilifi-pink text-kilifi-pink-dark hover:bg-kilifi-pink-light/60 font-semibold text-sm transition-all hover:-translate-y-0.5"
              >
                <MessageCircle className="h-4 w-4" />
                Order on WhatsApp
              </Link>
            )}
          </div>
        </div>

        <div className="relative z-10 w-full max-w-md py-2">
          <img
            src="/images/client-logo.jpg"
            onError={(e) => {
              e.currentTarget.src = '/logo.svg';
            }}
            alt={`${SHOP_INFO.businessName} Official Logo`}
            className="kilifi-logo-entrance w-full rounded-2xl border border-kilifi-cream-border shadow-md object-cover bg-white"
          />

          {floatingProducts[0] && (
            <div className="kilifi-float-slow hidden sm:flex items-center gap-2 bg-white/95 backdrop-blur border border-kilifi-cream-border rounded-2xl p-1.5 pr-3 shadow-lg absolute -bottom-3 -left-4">
              <img
                src={resolveProductImageUrl(floatingProducts[0].image_url)}
                onError={(e) => {
                  e.currentTarget.src = '/logo.svg';
                }}
                alt={floatingProducts[0].name}
                className="w-11 h-11 rounded-xl object-cover"
              />
              <div>
                <p className="text-[11px] font-bold text-kilifi-chocolate leading-tight">
                  {floatingProducts[0].name}
                </p>
                <p className="text-[10px] font-semibold text-kilifi-pink">
                  KSh {floatingProducts[0].base_price.toLocaleString()}
                </p>
              </div>
            </div>
          )}

          {floatingProducts[1] && (
            <div className="kilifi-float-alt hidden sm:flex items-center gap-2 bg-white/95 backdrop-blur border border-kilifi-cream-border rounded-2xl p-1.5 pr-3 shadow-lg absolute -top-3 -right-3">
              <img
                src={resolveProductImageUrl(floatingProducts[1].image_url)}
                onError={(e) => {
                  e.currentTarget.src = '/logo.svg';
                }}
                alt={floatingProducts[1].name}
                className="w-11 h-11 rounded-xl object-cover"
              />
              <div>
                <p className="text-[11px] font-bold text-kilifi-chocolate leading-tight">
                  {floatingProducts[1].name}
                </p>
                <p className="text-[10px] font-semibold text-kilifi-pink">
                  KSh {floatingProducts[1].base_price.toLocaleString()}
                </p>
              </div>
            </div>
          )}
        </div>
      </section>

      <section className="space-y-5">
        <RevealOnScroll className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="font-display text-2xl sm:text-3xl font-bold text-kilifi-chocolate">
              Featured Treats
            </h2>
            <p className="text-sm text-kilifi-chocolate-soft mt-1">
              Live prices and selections from our shop menu.
            </p>
          </div>
          <Link
            to="/menu"
            className="inline-flex items-center gap-1.5 text-sm font-semibold text-kilifi-pink hover:underline"
          >
            View full menu
            <ArrowRight className="h-4 w-4" />
          </Link>
        </RevealOnScroll>

        <StaleMenuBanner isStaleFallback={isStaleFallback} error={error} onRetry={refresh} />

        {loading && !data && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
            {[1, 2, 3].map((n) => (
              <div
                key={n}
                className="h-72 rounded-2xl bg-kilifi-cream-warm border border-kilifi-cream-border animate-pulse"
              />
            ))}
          </div>
        )}

        {featured.length > 0 && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
            {featured.map((product, idx) => {
              const options = getProductSellingOptions(product);
              return (
                <RevealOnScroll key={product.id} delayMs={Math.min(idx * 60, 240)}>
                  <article className="group h-full rounded-2xl bg-white border border-kilifi-cream-border overflow-hidden shadow-sm hover:shadow-lg hover:-translate-y-1 transition-all duration-300 flex flex-col">
                    <div className="aspect-[4/3] bg-kilifi-cream-warm overflow-hidden">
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
                    </div>
                    <div className="p-5 flex-1 flex flex-col justify-between gap-4">
                      <div>
                        <p className="text-xs font-bold uppercase tracking-wide text-kilifi-pink">
                          {product.category_name}
                        </p>
                        <h3 className="font-display text-lg font-bold text-kilifi-chocolate mt-0.5">
                          {product.name}
                        </h3>
                        {product.description && (
                          <p className="text-xs text-kilifi-chocolate-soft mt-1 line-clamp-2">
                            {product.description}
                          </p>
                        )}
                      </div>
                      <div className="space-y-3">
                        <div className="flex flex-wrap gap-1.5">
                          {options.map((opt) => (
                            <span
                              key={opt.id}
                              className="inline-flex items-center px-2.5 py-1 rounded-full bg-kilifi-cream-warm border border-kilifi-cream-border text-xs font-semibold text-kilifi-chocolate"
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
                </RevealOnScroll>
              );
            })}
          </div>
        )}
      </section>

      <RevealOnScroll className="rounded-3xl bg-white border border-kilifi-cream-border p-6 sm:p-8 shadow-sm">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-center">
          <div className="lg:col-span-6 space-y-4">
            <div className="space-y-1.5">
              <p className="text-xs font-bold uppercase tracking-wider text-kilifi-pink">Our Brand Promise</p>
              <h2 className="font-display text-2xl sm:text-3xl font-bold text-kilifi-chocolate">
                Made with Love, Served with a Smile
              </h2>
              <p className="text-sm text-kilifi-chocolate-soft leading-relaxed">
                We don&apos;t just serve ice cream, we create happy moments. Every scoop, sundae, and milkshake is crafted for families, friends, and coastal sunshine.
              </p>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {[
                { icon: Sparkles, title: 'Premium Ingredients', desc: 'Rich, creamy flavours crafted for pure taste.' },
                { icon: Award, title: 'Top Quality Every Time', desc: 'Fresh, consistent treats made with care.' },
                { icon: Smile, title: 'Happy Moments', desc: 'Scoop, smile, repeat with every visit.' },
                { icon: Users, title: 'Made for Everyone', desc: 'Classic scoops, exotics, sorbets, and sundaes.' },
              ].map((pillar) => {
                const Icon = pillar.icon;
                return (
                  <div
                    key={pillar.title}
                    className="rounded-2xl bg-kilifi-cream-warm/80 border border-kilifi-cream-border p-3.5 flex items-start gap-3"
                  >
                    <div className="w-9 h-9 rounded-xl bg-kilifi-pink-light text-kilifi-pink flex items-center justify-center shrink-0">
                      <Icon className="h-4 w-4" />
                    </div>
                    <div>
                      <h3 className="text-sm font-bold text-kilifi-chocolate">{pillar.title}</h3>
                      <p className="text-xs text-kilifi-chocolate-soft mt-0.5 leading-snug">{pillar.desc}</p>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="lg:col-span-6">
            <div className="rounded-2xl overflow-hidden border border-kilifi-cream-border bg-kilifi-cream-warm shadow-sm">
              <img
                src="/images/brand/banner-one-scoop-away.jpg"
                alt="ICE CREAM SHOP KILIFI Happiness is just one scoop away"
                width={828}
                height={461}
                loading="lazy"
                decoding="async"
                className="w-full h-auto object-contain"
              />
            </div>
          </div>
        </div>
      </RevealOnScroll>

      <RevealOnScroll className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div className="rounded-3xl bg-white border border-kilifi-cream-border p-6 sm:p-8 space-y-3 shadow-sm">
          <h2 className="font-display text-xl font-bold text-kilifi-chocolate">About Our Shop</h2>
          <p className="text-sm text-kilifi-chocolate-soft leading-relaxed">
            {SHOP_INFO.businessName} is dedicated to bringing bright, memorable flavours to the coast from classic Vanilla and Chocolate scoops to Mango, Coconut, Pistachio, Kulfi, and loaded Sundaes.
          </p>
          <Link to="/gallery" className="inline-block text-sm font-semibold text-kilifi-pink hover:underline">
            Explore our photo gallery
          </Link>
        </div>

        <div className="rounded-3xl bg-kilifi-cream-warm border border-kilifi-cream-border p-6 sm:p-8 space-y-3 shadow-sm">
          <h2 className="font-display text-xl font-bold text-kilifi-chocolate">Visit & Hours</h2>
          <p className="text-sm text-kilifi-chocolate-soft flex items-start gap-2">
            <MapPin className="h-4 w-4 text-kilifi-pink shrink-0 mt-0.5" />
            <span>{SHOP_INFO.address}</span>
          </p>
          <p className="text-sm text-kilifi-chocolate-soft flex items-start gap-2">
            <Clock className="h-4 w-4 text-kilifi-pink shrink-0 mt-0.5" />
            <span>{SHOP_INFO.openingHours}</span>
          </p>
          <div className="pt-1 flex flex-wrap gap-3">
            <Link to="/visit-us" className="text-sm font-semibold text-kilifi-pink hover:underline">
              Visit Us
            </Link>
            <Link to="/contact" className="text-sm font-semibold text-kilifi-chocolate hover:underline">
              Contact Us
            </Link>
          </div>
        </div>
      </RevealOnScroll>

      <OrderModal
        product={orderProduct}
        flavours={data?.flavours ?? []}
        onClose={() => setOrderProduct(null)}
      />
    </div>
  );
}
