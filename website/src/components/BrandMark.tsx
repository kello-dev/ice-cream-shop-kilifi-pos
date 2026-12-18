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
        width={130}
        height={48}
        decoding="async"
        className={
          compact
            ? 'h-9 w-auto max-w-[105px] rounded-lg object-contain bg-white p-0.5 border border-kilifi-cream-border shadow-sm shrink-0'
            : 'h-10 sm:h-12 w-auto max-w-[118px] sm:max-w-[140px] rounded-xl object-contain bg-white p-1 border border-kilifi-cream-border shadow-sm shrink-0'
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
