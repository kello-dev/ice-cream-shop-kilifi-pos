import { useEffect, useState } from 'react';
import { MessageCircle, Printer, X } from 'lucide-react';
import { ReceiptData } from '../types';

function normalizeKenyanWhatsAppPhone(raw: string): string {
  const cleaned = raw.replace(/[\s\-()]/g, '');
  if (/^\+254(7|1)\d{8}$/.test(cleaned)) return cleaned.slice(1);
  if (/^254(7|1)\d{8}$/.test(cleaned)) return cleaned;
  if (/^0(7|1)\d{8}$/.test(cleaned)) return `254${cleaned.slice(1)}`;
  if (/^(7|1)\d{8}$/.test(cleaned)) return `254${cleaned}`;
  throw new Error('Enter a valid Kenyan phone number (e.g. 0712345678 or +254712345678).');
}

function formatWhatsAppReceiptText(receipt: ReceiptData): string {
  const lines: string[] = [
    '*ICE CREAM SHOP KILIFI*',
    '_Scoops of Happiness, Sweet Memories._',
    'Kilifi, Kenya',
    '',
    `Receipt #: ${receipt.receiptNumber}`,
    `Date: ${new Date(receipt.soldAt).toLocaleString()}`,
    `Cashier: ${receipt.cashierName}`,
    '------------------------',
  ];

  for (const item of receipt.items) {
    const flavourPart =
      item.flavourName && item.flavourName !== item.productName ? ` (${item.flavourName})` : '';
    const toppingsPart = item.hasToppings ? ' [With Toppings]' : '';
    lines.push(
      `${item.quantity}x ${item.productName}${flavourPart}${toppingsPart} @ KSh ${item.unitPrice.toLocaleString()} = KSh ${item.lineTotal.toLocaleString()}`
    );
  }

  lines.push('------------------------');
  lines.push(`Subtotal: KSh ${receipt.subtotal.toLocaleString()}`);
  if (receipt.discountAmount > 0) {
    lines.push(`Discount: -KSh ${receipt.discountAmount.toLocaleString()}`);
  }
  lines.push(`*TOTAL: KSh ${receipt.totalAmount.toLocaleString()}*`);
  lines.push(`Payment: ${receipt.paymentMethod} (${receipt.paymentStatus})`);
  if (receipt.inHousePerson) {
    lines.push(`In-House Person: ${receipt.inHousePerson}`);
  }
  if (receipt.transactionReference) {
    lines.push(`Ref: ${receipt.transactionReference}`);
  }
  lines.push('');
  lines.push('Thank you for visiting Ice Cream Shop Kilifi!');

  const fullText = lines.join('\n');
  if (fullText.length > 1800) {
    return `${fullText.slice(0, 1750)}\n...\nTotal: KSh ${receipt.totalAmount.toLocaleString()}\nThank you for visiting Ice Cream Shop Kilifi!`;
  }
  return fullText;
}

export function ReceiptModal({
  receipt,
  onClose,
}: {
  receipt: ReceiptData | null;
  onClose: () => void;
}) {
  const [showWa, setShowWa] = useState(false);
  const [waPhone, setWaPhone] = useState('');
  const [waError, setWaError] = useState('');
  const [waNotice, setWaNotice] = useState('');

  useEffect(() => {
    setShowWa(false);
    setWaPhone('');
    setWaError('');
    setWaNotice('');
  }, [receipt]);

  useEffect(() => {
    if (!receipt) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [receipt, onClose]);

  if (!receipt) return null;

  const handleOpenWhatsApp = () => {
    setWaError('');
    setWaNotice('');
    try {
      const normalized = normalizeKenyanWhatsAppPhone(waPhone);
      const message = formatWhatsAppReceiptText(receipt);
      if (!navigator.onLine) {
        try {
          const key = 'kilifi_prepared_whatsapp_receipts';
          const existing = JSON.parse(localStorage.getItem(key) || '[]');
          existing.unshift({
            receiptNumber: receipt.receiptNumber,
            phone: normalized,
            message,
            preparedAt: new Date().toISOString(),
          });
          localStorage.setItem(key, JSON.stringify(existing.slice(0, 30)));
        } catch {
          // ignore storage quota errors
        }
        setWaNotice('Receipt prepared and saved offline. Reconnect to internet to open WhatsApp.');
        return;
      }
      const url = `https://wa.me/${normalized}?text=${encodeURIComponent(message)}`;
      const win = window.open(url, '_blank', 'noopener,noreferrer');
      if (!win) {
        setWaError('Unable to open WhatsApp (pop-up may be blocked or WhatsApp is unavailable).');
        return;
      }
      setWaNotice('WhatsApp opened with prefilled receipt. Confirm send inside WhatsApp.');
    } catch (err: any) {
      setWaError(err?.message || 'Invalid phone number');
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md max-h-[90vh] flex flex-col rounded-2xl bg-white shadow-2xl border border-kilifi-cream-border overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="no-print shrink-0 flex items-center justify-between border-b border-kilifi-cream-border bg-kilifi-cream-warm px-4 py-3">
          <h3 className="font-semibold text-sm text-kilifi-chocolate">Receipt Preview</h3>
          <div className="flex items-center gap-1.5">
            <button
              onClick={() => window.print()}
              className="inline-flex items-center gap-1 rounded-lg bg-kilifi-pink px-2.5 py-1.5 text-xs font-medium text-white hover:bg-kilifi-pink-dark transition"
            >
              <Printer className="h-3.5 w-3.5" />
              Print Receipt
            </button>
            <button
              onClick={() => setShowWa((v) => !v)}
              className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-emerald-700 transition"
            >
              <MessageCircle className="h-3.5 w-3.5" />
              Share via WhatsApp
            </button>
            <button
              onClick={onClose}
              aria-label="Close receipt"
              className="rounded-lg p-1.5 text-kilifi-chocolate-soft hover:bg-kilifi-cream-border/50"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {showWa && (
          <div className="no-print shrink-0 border-b border-kilifi-cream-border bg-emerald-50/70 px-4 py-3 space-y-2 text-xs">
            <div className="font-semibold text-emerald-900">Share Receipt via WhatsApp</div>
            <div className="flex gap-2">
              <input
                type="tel"
                value={waPhone}
                onChange={(e) => setWaPhone(e.target.value)}
                placeholder="Customer phone (07XXXXXXXX or +254...)"
                className="flex-1 rounded-lg border border-emerald-200 bg-white px-2.5 py-1.5 text-xs focus:outline-none"
              />
              <button
                type="button"
                onClick={handleOpenWhatsApp}
                className="rounded-lg bg-emerald-600 px-3 py-1.5 font-semibold text-white hover:bg-emerald-700"
              >
                Open WhatsApp
              </button>
            </div>
            {waError && <div className="text-red-700">{waError}</div>}
            {waNotice && <div className="text-emerald-800">{waNotice}</div>}
          </div>
        )}

        <div className="flex-1 overflow-y-auto p-6 text-sm text-kilifi-chocolate font-mono">
          <div className="text-center border-b border-dashed border-kilifi-chocolate/30 pb-4 mb-4">
            <img src="/logo.svg" alt="Kilifi Logo" className="h-12 w-12 mx-auto mb-2" />
            <div className="font-bold text-base tracking-wide">ICE CREAM SHOP KILIFI</div>
            <div className="text-xs italic text-kilifi-chocolate-soft">
              Scoops of Happiness, Sweet Memories.
            </div>
            <div className="text-xs mt-1">Kilifi, Kenya</div>
          </div>

          <div className="space-y-1 text-xs mb-4">
            <div className="flex justify-between">
              <span>Receipt #:</span>
              <span className="font-semibold">{receipt.receiptNumber}</span>
            </div>
            <div className="flex justify-between">
              <span>Date:</span>
              <span>{new Date(receipt.soldAt).toLocaleString()}</span>
            </div>
            <div className="flex justify-between">
              <span>Terminal:</span>
              <span>{receipt.terminalId}</span>
            </div>
            <div className="flex justify-between">
              <span>Cashier:</span>
              <span>{receipt.cashierName}</span>
            </div>
            {receipt.createdOffline && (
              <div className="text-center mt-1 rounded bg-amber-100 px-2 py-0.5 text-[11px] text-amber-900">
                OFFLINE RECEIPT (QUEUED FOR SYNC)
              </div>
            )}
          </div>

          <div className="border-t border-b border-dashed border-kilifi-chocolate/30 py-3 space-y-2 mb-4">
            {receipt.items.map((item, idx) => (
              <div key={idx}>
                <div className="flex justify-between font-medium">
                  <span>
                    {item.quantity}x {item.productName}
                    {item.flavourName && item.flavourName !== item.productName
                      ? ` (${item.flavourName})`
                      : ''}
                  </span>
                  <span>KSh {item.lineTotal.toLocaleString()}</span>
                </div>
                <div className="text-[11px] text-kilifi-chocolate-soft pl-4">
                  @ KSh {item.unitPrice.toLocaleString()}
                  {item.hasToppings ? ' • With Toppings' : ''}
                </div>
              </div>
            ))}
          </div>

          <div className="space-y-1 text-xs mb-4">
            <div className="flex justify-between">
              <span>Subtotal:</span>
              <span>KSh {receipt.subtotal.toLocaleString()}</span>
            </div>
            {receipt.discountAmount > 0 && (
              <div className="flex justify-between text-kilifi-pink">
                <span>Discount:</span>
                <span>- KSh {receipt.discountAmount.toLocaleString()}</span>
              </div>
            )}
            {receipt.taxAmount > 0 && (
              <div className="flex justify-between">
                <span>Tax ({receipt.taxRate}%):</span>
                <span>KSh {receipt.taxAmount.toLocaleString()}</span>
              </div>
            )}
            <div className="flex justify-between text-base font-bold border-t border-dashed border-kilifi-chocolate/30 pt-2 mt-2">
              <span>TOTAL:</span>
              <span>KSh {receipt.totalAmount.toLocaleString()}</span>
            </div>
          </div>

          <div className="border-t border-dashed border-kilifi-chocolate/30 pt-3 text-xs space-y-1">
            <div className="flex justify-between">
              <span>Payment Method:</span>
              <span className="font-semibold">{receipt.paymentMethod}</span>
            </div>
            <div className="flex justify-between">
              <span>Payment Status:</span>
              <span
                className={`font-bold ${
                  receipt.paymentStatus === 'PAID' ? 'text-emerald-700' : 'text-amber-700'
                }`}
              >
                {receipt.paymentStatus}
              </span>
            </div>
            {receipt.inHousePerson && (
              <div className="flex justify-between">
                <span>In-House Person:</span>
                <span className="font-semibold">{receipt.inHousePerson}</span>
              </div>
            )}
            {receipt.payments && receipt.payments.length > 1 && (
              <div className="pt-1 space-y-0.5 text-[11px] text-kilifi-chocolate-soft">
                {receipt.payments.map((leg, idx) => (
                  <div key={idx} className="flex justify-between">
                    <span>
                      • {leg.method} ({leg.status})
                    </span>
                    <span>KSh {leg.amount.toLocaleString()}</span>
                  </div>
                ))}
              </div>
            )}
            {receipt.transactionReference && (
              <div className="flex justify-between">
                <span>Reference:</span>
                <span>{receipt.transactionReference}</span>
              </div>
            )}
            {receipt.amountTendered !== undefined && receipt.amountTendered !== null && (
              <div className="flex justify-between">
                <span>Tendered:</span>
                <span>KSh {receipt.amountTendered.toLocaleString()}</span>
              </div>
            )}
            {receipt.changeGiven !== undefined && receipt.changeGiven !== null && (
              <div className="flex justify-between">
                <span>Change:</span>
                <span>KSh {receipt.changeGiven.toLocaleString()}</span>
              </div>
            )}
          </div>

          <div className="text-center text-xs text-kilifi-chocolate-soft mt-5">
            Thank you for visiting Ice Cream Shop Kilifi!
          </div>
        </div>
      </div>
    </div>
  );
}
