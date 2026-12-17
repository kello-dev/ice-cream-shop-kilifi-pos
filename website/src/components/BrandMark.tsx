import { useState } from 'react';
import { SHOP_INFO } from '../config/shopInfo';

export function BrandMark({ compact = false }: { compact?: boolean }) {
  const [src, setSrc] = useState('/images/client-logo.jpg');

  return (
    <div className="flex items-center gap-3">
      <img
        src={src}
        onError={() => setSrc('/logo.svg')}
        alt={`${SHOP_INFO.businessName} Logo`}
        className={
          compact
            ? 'h-10 w-10 rounded-full object-cover border border-kilifi-cream-border shadow-sm bg-kilifi-cream'
            : 'h-12 w-12 sm:h-14 sm:w-14 rounded-full object-cover border border-kilifi-cream-border shadow-sm bg-kilifi-cream'
        }
      />
      <div>
        <span
          className={`block font-display font-bold tracking-tight text-kilifi-chocolate ${
            compact ? 'text-base leading-tight' : 'text-lg sm:text-xl leading-tight'
          }`}
        >
          ICE CREAM SHOP <span className="text-kilifi-pink">KILIFI</span>
        </span>
        <span className="block text-xs font-medium italic text-kilifi-chocolate-soft">
          {SHOP_INFO.tagline}
        </span>
      </div>
    </div>
  );
}
