import { useEffect } from 'react';
import { Printer, X } from 'lucide-react';
import { ReceiptData } from '../types';

export function ReceiptModal({
  receipt,
  onClose,
}: {
  receipt: ReceiptData | null;
  onClose: () => void;
}) {
  useEffect(() => {
    if (!receipt) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [receipt, onClose]);

  if (!receipt) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md max-h-[90vh] flex flex-col rounded-2xl bg-white shadow-2xl border border-kilifi-cream-border overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="no-print shrink-0 flex items-center justify-between border-b border-kilifi-cream-border bg-kilifi-cream-warm px-5 py-3">
          <h3 className="font-semibold text-kilifi-chocolate">Receipt Preview</h3>
          <div className="flex items-center gap-2">
            <button
              onClick={() => window.print()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-kilifi-pink px-3 py-1.5 text-sm font-medium text-white hover:bg-kilifi-pink-dark transition"
            >
              <Printer className="h-4 w-4" />
              Print
            </button>
            <button
              onClick={onClose}
              aria-label="Close receipt"
              className="rounded-lg p-1.5 text-kilifi-chocolate-soft hover:bg-kilifi-cream-border/50"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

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
