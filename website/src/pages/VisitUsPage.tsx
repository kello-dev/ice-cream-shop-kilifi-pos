import { MapPin, Clock, Phone, ExternalLink } from 'lucide-react';
import { SHOP_INFO } from '../config/shopInfo';

export function VisitUsPage() {
  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 py-8 sm:py-12 space-y-8">
      <div>
        <h1 className="font-display text-3xl sm:text-4xl font-bold text-kilifi-chocolate">Visit Us</h1>
        <p className="text-sm text-kilifi-chocolate-soft mt-1">
          Find {SHOP_INFO.businessName} in Kilifi.
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div className="rounded-3xl bg-white border border-kilifi-cream-border p-6 sm:p-8 space-y-5 shadow-sm">
          <div className="flex items-start gap-3">
            <MapPin className="h-5 w-5 text-kilifi-pink shrink-0 mt-0.5" />
            <div>
              <h2 className="font-display text-lg font-bold text-kilifi-chocolate">Location</h2>
              <p className="text-sm text-kilifi-chocolate-soft mt-1">{SHOP_INFO.address}</p>
              {!SHOP_INFO.addressConfirmed && (
                <span className="inline-block mt-1.5 px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-900 text-[11px] font-semibold">
                  Address Placeholder Pending Owner Confirmation
                </span>
              )}
            </div>
          </div>

          <div className="flex items-start gap-3">
            <Clock className="h-5 w-5 text-kilifi-pink shrink-0 mt-0.5" />
            <div>
              <h2 className="font-display text-lg font-bold text-kilifi-chocolate">Opening Hours</h2>
              <p className="text-sm text-kilifi-chocolate-soft mt-1">{SHOP_INFO.openingHours}</p>
              {!SHOP_INFO.hoursConfirmed && (
                <span className="inline-block mt-1.5 px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-900 text-[11px] font-semibold">
                  Hours Placeholder Pending Owner Confirmation
                </span>
              )}
            </div>
          </div>

          <div className="flex items-start gap-3">
            <Phone className="h-5 w-5 text-kilifi-pink shrink-0 mt-0.5" />
            <div>
              <h2 className="font-display text-lg font-bold text-kilifi-chocolate">Telephone</h2>
              {SHOP_INFO.phoneHref ? (
                <a
                  href={SHOP_INFO.phoneHref}
                  className="text-sm font-semibold text-kilifi-pink hover:underline mt-1 inline-block"
                >
                  {SHOP_INFO.phoneDisplay}
                </a>
              ) : (
                <p className="text-sm text-kilifi-chocolate-soft mt-1">{SHOP_INFO.phoneDisplay}</p>
              )}
            </div>
          </div>

          <a
            href={SHOP_INFO.googleMapsUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-2 px-5 py-3 rounded-full bg-kilifi-pink hover:bg-kilifi-pink-dark text-white text-sm font-semibold transition-colors"
          >
            Open in Google Maps
            <ExternalLink className="h-4 w-4" />
          </a>
        </div>

        <div className="rounded-3xl bg-kilifi-cream-warm border border-kilifi-cream-border p-6 sm:p-8 flex flex-col justify-between gap-5">
          <div className="flex flex-col sm:flex-row items-center gap-5 bg-white rounded-2xl border border-kilifi-cream-border p-4 shadow-sm">
            <img
              src="/images/brand/crest-kilifi-coastal.jpg"
              alt="ICE CREAM SHOP KILIFI coastal palm tree and dhow crest"
              width={540}
              height={549}
              loading="lazy"
              decoding="async"
              className="w-36 sm:w-40 h-auto rounded-xl object-contain shrink-0"
            />
            <div className="space-y-2 text-center sm:text-left">
              <p className="text-xs font-bold uppercase tracking-wider text-kilifi-pink">Kilifi Coast</p>
              <p className="font-display text-lg font-bold text-kilifi-chocolate leading-snug">
                Scoops of happiness await you. Thank you for supporting local in Kilifi!
              </p>
              <p className="text-xs text-kilifi-chocolate-soft">
                {SHOP_INFO.tagline}
              </p>
            </div>
          </div>
          <p className="text-xs text-kilifi-chocolate-soft">
            {SHOP_INFO.mapsConfirmed
              ? 'Pinpoint directions verified by shop management.'
              : 'Opens Google Maps search for Naivas – Bofa Road, opposite Kaloleni Probox Stage, next to Alliance Tower, Kilifi, Kenya.'}
          </p>
        </div>
      </div>
    </div>
  );
}
