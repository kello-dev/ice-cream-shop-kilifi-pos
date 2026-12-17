import { useEffect, useRef } from 'react';
import { X, ChevronLeft, ChevronRight } from 'lucide-react';
import { PublicProduct } from '../types/menu';
import { resolveProductImageUrl } from '../services/publicMenuApi';

export function ImageLightbox({
  products,
  activeIndex,
  onClose,
  onNavigate,
}: {
  products: PublicProduct[];
  activeIndex: number | null;
  onClose: () => void;
  onNavigate: (nextIndex: number) => void;
}) {
  const isOpen = activeIndex !== null && activeIndex >= 0 && activeIndex < products.length;
  const product = isOpen ? products[activeIndex] : null;
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (isOpen) {
      if (!triggerRef.current && document.activeElement instanceof HTMLElement) {
        triggerRef.current = document.activeElement;
      }
      closeBtnRef.current?.focus();
    } else if (triggerRef.current) {
      const prev = triggerRef.current;
      triggerRef.current = null;
      prev.focus();
    }
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if (e.key === 'ArrowLeft' && activeIndex !== null) {
        onNavigate((activeIndex - 1 + products.length) % products.length);
      }
      if (e.key === 'ArrowRight' && activeIndex !== null) {
        onNavigate((activeIndex + 1) % products.length);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, activeIndex, products.length, onClose, onNavigate]);

  if (!isOpen || !product || activeIndex === null) return null;

  return (
    <div
      className="fixed inset-0 z-[60] bg-kilifi-chocolate/80 backdrop-blur-sm flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label={product.name}
      onClick={onClose}
    >
      <div
        className="relative max-w-3xl w-full bg-kilifi-cream rounded-3xl overflow-hidden shadow-2xl border border-kilifi-cream-border"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          ref={closeBtnRef}
          type="button"
          onClick={onClose}
          aria-label="Close image preview"
          className="absolute top-3 right-3 z-10 p-2 rounded-full bg-white/90 text-kilifi-chocolate hover:bg-white shadow focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kilifi-pink"
        >
          <X className="h-5 w-5" />
        </button>

        <div className="relative bg-kilifi-cream-warm aspect-[4/3] max-h-[70vh] w-full flex items-center justify-center">
          <img
            src={resolveProductImageUrl(product.image_url)}
            onError={(e) => {
              e.currentTarget.src = '/logo.svg';
            }}
            alt={product.name}
            className="w-full h-full object-contain"
          />
          {products.length > 1 && (
            <>
              <button
                type="button"
                aria-label="Previous image"
                onClick={() => onNavigate((activeIndex - 1 + products.length) % products.length)}
                className="absolute left-3 top-1/2 -translate-y-1/2 p-2 rounded-full bg-white/90 text-kilifi-chocolate hover:bg-white shadow"
              >
                <ChevronLeft className="h-5 w-5" />
              </button>
              <button
                type="button"
                aria-label="Next image"
                onClick={() => onNavigate((activeIndex + 1) % products.length)}
                className="absolute right-3 top-1/2 -translate-y-1/2 p-2 rounded-full bg-white/90 text-kilifi-chocolate hover:bg-white shadow"
              >
                <ChevronRight className="h-5 w-5" />
              </button>
            </>
          )}
        </div>

        <div className="p-5 flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-kilifi-pink">
              {product.category_name}
            </p>
            <h3 className="font-display text-xl font-bold text-kilifi-chocolate">{product.name}</h3>
            {product.description && (
              <p className="text-sm text-kilifi-chocolate-soft mt-1">{product.description}</p>
            )}
          </div>
          <p className="text-base font-bold text-kilifi-chocolate">
            KSh {product.base_price.toLocaleString()}
          </p>
        </div>
      </div>
    </div>
  );
}
