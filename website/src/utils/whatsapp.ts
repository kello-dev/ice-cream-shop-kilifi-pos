import { SHOP_INFO } from '../config/shopInfo';

export interface WhatsAppOrderParams {
  productName: string;
  sizeLabel?: string | null;
  flavourName?: string | null;
  quantity: number;
  estimatedTotal?: number | null;
}

export function buildWhatsAppOrderMessage(params: WhatsAppOrderParams): string {
  const lines = [
    `Hello ${SHOP_INFO.businessName}. I would like to order:`,
    '',
    `Product: ${params.productName}`,
  ];
  if (params.sizeLabel) {
    lines.push(`Size: ${params.sizeLabel}`);
  }
  if (params.flavourName) {
    lines.push(`Flavour: ${params.flavourName}`);
  }
  lines.push(`Quantity: ${Math.max(1, Math.floor(params.quantity || 1))}`);
  if (typeof params.estimatedTotal === 'number' && Number.isFinite(params.estimatedTotal)) {
    lines.push(`Estimated Total: KSh ${params.estimatedTotal.toLocaleString()}`);
  }
  lines.push('');
  lines.push('Please confirm availability and collection/delivery arrangements.');
  return lines.join('\n');
}

export function buildWhatsAppOrderUrl(message: string): string | null {
  if (!SHOP_INFO.whatsappDigits) return null;
  const digits = SHOP_INFO.whatsappDigits.replace(/\D/g, '');
  if (!digits) return null;
  return `https://wa.me/${digits}?text=${encodeURIComponent(message)}`;
}
