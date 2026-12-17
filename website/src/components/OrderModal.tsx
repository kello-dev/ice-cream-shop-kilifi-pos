import { useEffect, useState } from 'react';
import { MessageCircle, X, Copy, Check } from 'lucide-react';
import { PublicFlavour, PublicProduct } from '../types/menu';
import { getProductSellingOptions } from '../utils/sellingOptions';
import { buildWhatsAppOrderMessage, buildWhatsAppOrderUrl } from '../utils/whatsapp';
import { resolveProductImageUrl } from '../services/publicMenuApi';

export function OrderModal({
  product,
  flavours,
  onClose,
}: {
  product: PublicProduct | null;
  flavours: PublicFlavour[];
  onClose: () => void;
}) {
  const options = product ? getProductSellingOptions(product) : [];
  const [selectedOptionId, setSelectedOptionId] = useState<'plain' | 'toppings'>('plain');
  const [selectedFlavour, setSelectedFlavour] = useState<string>('');
  const [quantity, setQuantity] = useState<number>(1);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!product) return;
    const opts = getProductSellingOptions(product);
    setSelectedOptionId(opts[0]?.id ?? 'plain');
    if (product.flavour_name) {
      setSelectedFlavour(product.flavour_name);
    } else if (product.requires_flavour && flavours.length > 0) {
      setSelectedFlavour(flavours[0].name);
    } else {
      setSelectedFlavour('');
    }
    setQuantity(1);
    setCopied(false);
  }, [product, flavours]);

  if (!product) return null;

  const activeOption = options.find((o) => o.id === selectedOptionId) ?? options[0];
  const showSizeSelector = options.length > 1 || product.has_toppings_option;
  const sizeLabel = showSizeSelector ? activeOption?.label : null;
  const flavourForMessage = product.flavour_name || (product.requires_flavour ? selectedFlavour : null);

  const estimatedTotal = (activeOption?.price ?? product.base_price) * quantity;

  const message = buildWhatsAppOrderMessage({
    productName: product.name,
    sizeLabel,
    flavourName: flavourForMessage,
    quantity,
    estimatedTotal,
  });
  const waUrl = buildWhatsAppOrderUrl(message);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(message);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-kilifi-chocolate/60 backdrop-blur-sm flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`Order ${product.name}`}
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-3xl bg-kilifi-cream border border-kilifi-cream-border shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-6 py-4 border-b border-kilifi-cream-border">
          <h2 className="font-display text-xl font-bold text-kilifi-chocolate">Order via WhatsApp</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close order modal"
            className="p-1.5 rounded-full hover:bg-kilifi-cream-warm text-kilifi-chocolate"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="p-6 space-y-5">
          <div className="flex items-center gap-4">
            <img
              src={resolveProductImageUrl(product.image_url)}
              onError={(e) => {
                e.currentTarget.src = '/logo.svg';
              }}
              alt={product.name}
              className="h-16 w-16 rounded-2xl object-cover border border-kilifi-cream-border bg-kilifi-cream-warm shrink-0"
            />
            <div>
              <p className="text-xs font-semibold uppercase text-kilifi-pink">{product.category_name}</p>
              <h3 className="font-display text-lg font-bold text-kilifi-chocolate">{product.name}</h3>
              <p className="text-sm font-semibold text-kilifi-chocolate-soft">
                KSh {(activeOption?.price ?? product.base_price).toLocaleString()} each
              </p>
            </div>
          </div>

          {options.length > 1 && (
            <div className="space-y-2">
              <label className="block text-xs font-bold uppercase tracking-wide text-kilifi-chocolate-soft">
                Select Size / Option
              </label>
              <div className="grid grid-cols-2 gap-2">
                {options.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setSelectedOptionId(opt.id)}
                    className={`px-3.5 py-2.5 rounded-xl border text-sm font-semibold transition-colors ${
                      selectedOptionId === opt.id
                        ? 'bg-kilifi-pink text-white border-kilifi-pink'
                        : 'bg-white text-kilifi-chocolate border-kilifi-cream-border hover:bg-kilifi-cream-warm'
                    }`}
                  >
                    {opt.label} › KSh {opt.price.toLocaleString()}
                  </button>
                ))}
              </div>
            </div>
          )}

          {product.requires_flavour && !product.flavour_name && flavours.length > 0 && (
            <div className="space-y-2">
              <label
                htmlFor="order-flavour-select"
                className="block text-xs font-bold uppercase tracking-wide text-kilifi-chocolate-soft"
              >
                Select Flavour
              </label>
              <select
                id="order-flavour-select"
                value={selectedFlavour}
                onChange={(e) => setSelectedFlavour(e.target.value)}
                className="w-full rounded-xl border border-kilifi-cream-border bg-white px-3.5 py-2.5 text-sm font-medium text-kilifi-chocolate"
              >
                {flavours.map((f) => (
                  <option key={f.id} value={f.name}>
                    {f.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="flex items-center justify-between">
            <label className="text-xs font-bold uppercase tracking-wide text-kilifi-chocolate-soft">
              Quantity
            </label>
            <div className="inline-flex items-center gap-3 rounded-full border border-kilifi-cream-border bg-white px-3 py-1">
              <button
                type="button"
                aria-label="Decrease quantity"
                onClick={() => setQuantity((q) => Math.max(1, q - 1))}
                className="w-7 h-7 rounded-full hover:bg-kilifi-cream-warm font-bold"
              >
                -
              </button>
              <span className="text-sm font-bold min-w-[1.5rem] text-center">{quantity}</span>
              <button
                type="button"
                aria-label="Increase quantity"
                onClick={() => setQuantity((q) => Math.min(50, q + 1))}
                className="w-7 h-7 rounded-full hover:bg-kilifi-cream-warm font-bold"
              >
                +
              </button>
            </div>
          </div>

          <div className="rounded-2xl bg-kilifi-cream-warm border border-kilifi-cream-border p-3.5 space-y-2">
            <div className="flex items-center justify-between text-xs font-semibold text-kilifi-chocolate-soft">
              <span>Order Message Preview</span>
              <span>Estimated Total: KSh {estimatedTotal.toLocaleString()}</span>
            </div>
            <pre className="whitespace-pre-wrap font-sans text-xs text-kilifi-chocolate leading-relaxed">
              {message}
            </pre>
          </div>

          {waUrl ? (
            <a
              href={waUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="w-full inline-flex items-center justify-center gap-2 px-5 py-3 rounded-full bg-[#25D366] hover:bg-[#1EB954] text-white font-semibold text-sm transition-colors"
            >
              <MessageCircle className="h-4 w-4" />
              Order on WhatsApp
            </a>
          ) : (
            <div className="space-y-2">
              <p className="text-xs text-kilifi-chocolate-soft">
                WhatsApp ordering number is pending owner confirmation. You can copy your order message below:
              </p>
              <button
                type="button"
                onClick={handleCopy}
                className="w-full inline-flex items-center justify-center gap-2 px-5 py-3 rounded-full bg-kilifi-pink hover:bg-kilifi-pink-dark text-white font-semibold text-sm transition-colors"
              >
                {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                {copied ? 'Order Message Copied' : 'Copy Order Message'}
              </button>
            </div>
          )}

          <p className="text-[11px] text-kilifi-chocolate-soft text-center">
            Orders are confirmed directly with our shop team on WhatsApp before preparation or delivery.
          </p>
        </div>
      </div>
    </div>
  );
}
