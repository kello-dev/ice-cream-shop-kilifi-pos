import { useState } from 'react';
import { SHOP_INFO } from '../config/shopInfo';

export function BrandMark({ compact = false }: { compact?: boolean }) {
  const [src, setSrc] = useState('/images/client-logo.jpg');

  return (
    <div className="flex items-center gap-2.5 lg:gap-3 min-w-0">
      <img
        src={src}
        onError={() => setSrc('/logo.svg')}
        alt={`${SHOP_INFO.businessName} Logo`}
        width={130}
        height={48}
        decoding="async"
        className={
          compact
            ? 'h-9 w-auto max-w-[105px] rounded-lg object-contain bg-white p-0.5 border border-kilifi-cream-border shadow-sm shrink-0'
            : 'h-10 lg:h-12 w-auto max-w-[112px] lg:max-w-[140px] rounded-xl object-contain bg-white p-1 border border-kilifi-cream-border shadow-sm shrink-0'
        }
      />
      <div className="min-w-0">
        <span
          className={`block font-display font-bold tracking-tight text-kilifi-chocolate truncate ${
            compact ? 'text-base leading-tight' : 'text-sm sm:text-base lg:text-xl leading-tight'
          }`}
        >
          ICE CREAM SHOP <span className="text-kilifi-pink">KILIFI</span>
        </span>
        <span className="block md:hidden lg:block text-[11px] lg:text-xs font-medium italic text-kilifi-chocolate-soft truncate">
          {SHOP_INFO.tagline}
        </span>
      </div>
    </div>
  );
}
