import { MessageCircle, Phone, ArrowRight, MapPin, Clock } from 'lucide-react';
import { Link } from 'react-router-dom';
import { SHOP_INFO } from '../config/shopInfo';
import { buildWhatsAppOrderUrl } from '../utils/whatsapp';
import { SocialProfileButtons } from '../components/SocialLinks';

export function ContactPage() {
  const generalWaUrl = buildWhatsAppOrderUrl(
    `Hello ${SHOP_INFO.businessName}. I would like to place an order or ask a question.`
  );

  return (
    <div className="max-w-4xl mx-auto px-4 sm:px-6 py-8 sm:py-12 space-y-8">
      <div>
        <h1 className="font-display text-3xl sm:text-4xl font-bold text-kilifi-chocolate">Contact Us</h1>
        <p className="text-sm text-kilifi-chocolate-soft mt-1">
          Reach {SHOP_INFO.businessName} directly for orders, flavours, and availability.
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div className="rounded-3xl bg-white border border-kilifi-cream-border p-6 sm:p-8 space-y-4 shadow-sm">
          <div className="w-11 h-11 rounded-2xl bg-[#25D366]/15 text-[#1EB954] flex items-center justify-center">
            <MessageCircle className="h-5 w-5" />
          </div>
          <h2 className="font-display text-xl font-bold text-kilifi-chocolate">WhatsApp Orders</h2>
          <p className="text-sm text-kilifi-chocolate-soft">
            Choose any product from our Menu to generate a pre-filled WhatsApp order message with your preferred size, flavour, and quantity.
          </p>
          {generalWaUrl ? (
            <a
              href={generalWaUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-2 px-5 py-3 rounded-full bg-[#25D366] hover:bg-[#1EB954] text-white text-sm font-semibold transition-colors"
            >
              <MessageCircle className="h-4 w-4" />
              Chat on WhatsApp
            </a>
          ) : (
            <div className="space-y-3">
              <span className="inline-block px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-900 text-[11px] font-semibold">
                WhatsApp Number Placeholder Pending Owner Confirmation
              </span>
              <div>
                <Link
                  to="/menu"
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-full bg-kilifi-pink hover:bg-kilifi-pink-dark text-white text-sm font-semibold transition-colors"
                >
                  Browse Menu & Preview Order
                  <ArrowRight className="h-4 w-4" />
                </Link>
              </div>
            </div>
          )}
        </div>

        <div className="rounded-3xl bg-white border border-kilifi-cream-border p-6 sm:p-8 space-y-4 shadow-sm">
          <div className="w-11 h-11 rounded-2xl bg-kilifi-pink-light text-kilifi-pink flex items-center justify-center">
            <Phone className="h-5 w-5" />
          </div>
          <h2 className="font-display text-xl font-bold text-kilifi-chocolate">Call & Visit</h2>
          {SHOP_INFO.phoneHref ? (
            <div className="space-y-3">
              <p className="text-base font-bold text-kilifi-chocolate">{SHOP_INFO.phoneDisplay}</p>
              <a
                href={SHOP_INFO.phoneHref}
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-full bg-kilifi-pink hover:bg-kilifi-pink-dark text-white text-sm font-semibold transition-colors"
              >
                <Phone className="h-4 w-4" />
                Call Us
              </a>
            </div>
          ) : (
            <p className="text-sm text-kilifi-chocolate-soft">{SHOP_INFO.phoneDisplay}</p>
          )}

          <div className="pt-3 border-t border-kilifi-cream-border space-y-2 text-xs text-kilifi-chocolate-soft">
            <p className="flex items-start gap-2">
              <MapPin className="h-4 w-4 text-kilifi-pink shrink-0 mt-0.5" />
              <span>{SHOP_INFO.address}</span>
            </p>
            <p className="flex items-start gap-2">
              <Clock className="h-4 w-4 text-kilifi-pink shrink-0 mt-0.5" />
              <span>{SHOP_INFO.openingHours}</span>
            </p>
          </div>

          {(SHOP_INFO.instagramUrl || SHOP_INFO.facebookUrl) && (
            <div className="pt-2 flex flex-wrap gap-3">
              {SHOP_INFO.instagramUrl && (
                <a
                  href={SHOP_INFO.instagramUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-sm font-semibold text-kilifi-pink hover:underline"
                >
                  Instagram
                </a>
              )}
              {SHOP_INFO.facebookUrl && (
                <a
                  href={SHOP_INFO.facebookUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-sm font-semibold text-kilifi-pink hover:underline"
                >
                  Facebook
                </a>
              )}
            </div>
          )}
        </div>
      </div>

      <section className="rounded-[1.75rem_0.75rem_1.75rem_0.75rem] bg-kilifi-cream-warm border border-kilifi-cream-border p-5 sm:p-8 flex flex-col md:flex-row items-start md:items-center justify-between gap-5 shadow-sm">
        <div className="space-y-1">
          <p className="text-xs font-bold uppercase tracking-wider text-kilifi-pink">Follow Us</p>
          <h2 className="font-display text-2xl font-bold text-kilifi-chocolate">
            Connect with {SHOP_INFO.businessName}
          </h2>
          <p className="text-sm text-kilifi-chocolate-soft">
            Follow {SHOP_INFO.socialHandle} on Instagram and TikTok for fresh scoops and updates.
          </p>
        </div>
        <SocialProfileButtons />
      </section>

      <section className="rounded-3xl bg-white border border-kilifi-cream-border p-5 sm:p-8 space-y-4 shadow-sm">
        <div className="space-y-1">
          <p className="text-xs font-bold uppercase tracking-wider text-kilifi-pink">Community & Appreciation</p>
          <h2 className="font-display text-2xl font-bold text-kilifi-chocolate">
            Thank You for Being Part of Our Sweet Journey
          </h2>
          <p className="text-sm text-kilifi-chocolate-soft">
            Every visit and order brings scoops of happiness to Kilifi. We appreciate your support!
          </p>
        </div>
        <div className="rounded-2xl overflow-hidden border border-kilifi-cream-border bg-kilifi-cream-warm">
          <img
            src="/images/brand/banner-thank-you.jpg"
            alt="Thank You for being a part of our sweet journey at ICE CREAM SHOP KILIFI"
            width={1024}
            height={360}
            loading="lazy"
            decoding="async"
            className="w-full h-auto object-contain"
          />
        </div>
      </section>
    </div>
  );
}
