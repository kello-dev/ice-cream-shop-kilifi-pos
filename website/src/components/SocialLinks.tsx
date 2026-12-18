import { SHOP_INFO } from '../config/shopInfo';

export function InstagramIcon({ className = 'h-4 w-4' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <rect x="2" y="2" width="20" height="20" rx="5" ry="5" />
      <path d="M16 11.37A4 4 0 1 1 12.63 8 4 4 0 0 1 16 11.37z" />
      <line x1="17.5" y1="6.5" x2="17.51" y2="6.5" />
    </svg>
  );
}

export function TikTokIcon({ className = 'h-4 w-4' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      className={className}
      aria-hidden="true"
    >
      <path d="M19.59 6.69a4.83 4.83 0 0 1-3.77-4.25V2h-3.45v13.67a2.89 2.89 0 0 1-2.88 2.5 2.89 2.89 0 0 1-2.89-2.89 2.89 2.89 0 0 1 2.89-2.89c.28 0 .54.04.79.1V9.01a6.27 6.27 0 0 0-.79-.05 6.34 6.34 0 0 0-6.34 6.34 6.34 6.34 0 0 0 6.34 6.34 6.34 6.34 0 0 0 6.34-6.34V8.81a8.18 8.18 0 0 0 4.76 1.52V6.88a4.84 4.84 0 0 1-1-.19z" />
    </svg>
  );
}

export function SocialProfileButtons({ compact = false }: { compact?: boolean }) {
  return (
    <div className={`flex flex-wrap items-center gap-3 ${compact ? 'md:justify-end' : ''}`}>
      {SHOP_INFO.instagramUrl && (
        <a
          href={SHOP_INFO.instagramUrl}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Follow ${SHOP_INFO.businessName} on Instagram (${SHOP_INFO.socialHandle})`}
          className={
            compact
              ? 'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white/10 hover:bg-kilifi-pink text-white text-xs font-semibold transition-colors'
              : 'inline-flex items-center gap-2.5 px-5 py-3 rounded-full bg-gradient-to-r from-[#E1306C] to-[#C13584] hover:opacity-95 text-white text-sm font-semibold shadow-sm transition-all hover:-translate-y-0.5'
          }
        >
          <InstagramIcon className={compact ? 'h-3.5 w-3.5' : 'h-4 w-4'} />
          <span>{compact ? 'Instagram' : `Instagram (${SHOP_INFO.socialHandle})`}</span>
        </a>
      )}
      {SHOP_INFO.tiktokUrl && (
        <a
          href={SHOP_INFO.tiktokUrl}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Follow ${SHOP_INFO.businessName} on TikTok (${SHOP_INFO.socialHandle})`}
          className={
            compact
              ? 'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white/10 hover:bg-kilifi-pink text-white text-xs font-semibold transition-colors'
              : 'inline-flex items-center gap-2.5 px-5 py-3 rounded-full bg-kilifi-chocolate hover:bg-kilifi-chocolate/90 text-white text-sm font-semibold shadow-sm transition-all hover:-translate-y-0.5'
          }
        >
          <TikTokIcon className={compact ? 'h-3.5 w-3.5' : 'h-4 w-4'} />
          <span>{compact ? 'TikTok' : `TikTok (${SHOP_INFO.socialHandle})`}</span>
        </a>
      )}
    </div>
  );
}
