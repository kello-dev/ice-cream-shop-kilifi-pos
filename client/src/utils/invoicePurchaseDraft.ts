import type { Product } from '../types';

export interface InvoiceLineSpec {
  lineNumber: number;
  invoiceDescription: string;
  categoryName: string;
  productName: string;
  packetsPurchased: number;
  unitPriceExclVat: number;
  printedNetAmount: number;
  discrepancyNote?: string;
}

export interface PreparedInvoicePurchaseLine extends InvoiceLineSpec {
  clientPurchaseId: string;
  productId: string | null;
  matched: boolean;
  supplierName: string;
  purchaseUnit: string;
  scoopsPerPacket: number;
  conversionQuestionable: boolean;
  conversionWarning: string | null;
  totalEquivalentScoops: number;
  subtotal: number;
  vatAmount: number;
  totalCost: number;
  costPerScoop: number;
  vatTreatment: 'EXCLUSIVE';
  vatRate: number;
  purchaseDate: string;
  notes: string;
}

export interface ExcludedInvoiceItem {
  lineNumber: number;
  invoiceDescription: string;
  quantity: number;
  unitPriceExclVat: number;
  printedNetAmount: number;
  reason: string;
}

export interface PreparedSupplierInvoiceDraft {
  invoiceNumber: string;
  supplierName: string;
  supplierId: string | null;
  supplierFound: boolean;
  purchaseDate: string;
  dueDate: string;
  vatTreatment: 'EXCLUSIVE';
  vatRate: number;
  notes: string;
  lines: PreparedInvoicePurchaseLine[];
  excludedItems: ExcludedInvoiceItem[];
  totals: {
    lineCount: number;
    totalPackets: number;
    totalEquivalentScoops: number;
    subtotalExclVat: number;
    vatAmount: number;
    totalCostInclVat: number;
    printedInvoiceNet: number;
    printedInvoiceVat: number;
    printedInvoiceGross: number;
  };
  questionableConversionCount: number;
  unmatchedProductCount: number;
}

export const GLACIER_811853_MATCHED_SPECS: InvoiceLineSpec[] = [
  {
    lineNumber: 1,
    invoiceDescription: 'Amore Salted Caramel 4ltr',
    categoryName: 'Exotics',
    productName: 'Salted caramel',
    packetsPurchased: 1,
    unitPriceExclVat: 1425.56,
    printedNetAmount: 2851.22,
    discrepancyNote: 'Printed net 2,851.22 != 1 x 1,425.56; provisional Qty x Unit Price used',
  },
  {
    lineNumber: 2,
    invoiceDescription: 'D/land Vanilla 4ltr',
    categoryName: 'Daily Happiness Dose',
    productName: 'Vanilla',
    packetsPurchased: 5,
    unitPriceExclVat: 836.21,
    printedNetAmount: 6689.88,
    discrepancyNote: 'Printed net 6,689.88 != 5 x 836.21; provisional Qty x Unit Price used',
  },
  {
    lineNumber: 3,
    invoiceDescription: 'D/land Strawberry 4ltr',
    categoryName: 'Daily Happiness Dose',
    productName: 'Strawberry',
    packetsPurchased: 5,
    unitPriceExclVat: 836.21,
    printedNetAmount: 4181.85,
  },
  {
    lineNumber: 4,
    invoiceDescription: 'D/land Pistahio 4ltr',
    categoryName: 'Exotics',
    productName: 'Pistachio',
    packetsPurchased: 1,
    unitPriceExclVat: 836.21,
    printedNetAmount: 836.21,
  },
  {
    lineNumber: 5,
    invoiceDescription: 'D/land Banana 4ltr',
    categoryName: 'Exotics',
    productName: 'Banana',
    packetsPurchased: 1,
    unitPriceExclVat: 836.21,
    printedNetAmount: 836.21,
  },
  {
    lineNumber: 6,
    invoiceDescription: 'D/land Coconut 4ltr',
    categoryName: 'Exotics',
    productName: 'Coconut',
    packetsPurchased: 1,
    unitPriceExclVat: 836.21,
    printedNetAmount: 836.21,
  },
  {
    lineNumber: 7,
    invoiceDescription: 'D/land Coffee 4ltr',
    categoryName: 'Exotics',
    productName: 'Coffee',
    packetsPurchased: 1,
    unitPriceExclVat: 836.21,
    printedNetAmount: 836.21,
  },
  {
    lineNumber: 8,
    invoiceDescription: 'D/land Mangio 4ltr',
    categoryName: 'Exotics',
    productName: 'Mango',
    packetsPurchased: 1,
    unitPriceExclVat: 836.21,
    printedNetAmount: 836.21,
  },
  {
    lineNumber: 9,
    invoiceDescription: 'D/land Blueberry Swol 4ltr',
    categoryName: 'Exotics',
    productName: 'Blueberry',
    packetsPurchased: 1,
    unitPriceExclVat: 1172.41,
    printedNetAmount: 1172.41,
    discrepancyNote: 'Image print shows 3,817.23; provisional Qty x Unit Price (1,172.41) used',
  },
  {
    lineNumber: 10,
    invoiceDescription: 'D/land Peach Melba 4ltr',
    categoryName: 'Exotics',
    productName: 'Peach Melba',
    packetsPurchased: 3,
    unitPriceExclVat: 1272.41,
    printedNetAmount: 3817.23,
  },
  {
    lineNumber: 11,
    invoiceDescription: 'D/land Pinacolada 4ltr',
    categoryName: 'Exotics',
    productName: 'Pinacolada',
    packetsPurchased: 2,
    unitPriceExclVat: 1272.41,
    printedNetAmount: 2544.82,
  },
  {
    lineNumber: 12,
    invoiceDescription: 'D/land Lemon sorbet 4ltr',
    categoryName: 'Sorbets',
    productName: 'Lemon',
    packetsPurchased: 1,
    unitPriceExclVat: 1257.76,
    printedNetAmount: 1257.76,
  },
  {
    lineNumber: 13,
    invoiceDescription: 'D/land Orange sorbet 4ltr',
    categoryName: 'Sorbets',
    productName: 'Orange',
    packetsPurchased: 1,
    unitPriceExclVat: 1257.76,
    printedNetAmount: 1257.76,
  },
  {
    lineNumber: 14,
    invoiceDescription: 'D/land Pineapple sorbet 4ltr',
    categoryName: 'Sorbets',
    productName: 'Pineapple',
    packetsPurchased: 1,
    unitPriceExclVat: 1257.76,
    printedNetAmount: 1257.76,
  },
  {
    lineNumber: 15,
    invoiceDescription: 'D/land Orange Sorbet 4ltr (Price 1,425.86)',
    categoryName: 'Sorbets',
    productName: 'Orange',
    packetsPurchased: 3,
    unitPriceExclVat: 1425.86,
    printedNetAmount: 4277.92,
  },
  {
    lineNumber: 17,
    invoiceDescription: 'D/land Butter Scutch 4ltr',
    categoryName: 'Exotics',
    productName: 'Butter scotch',
    packetsPurchased: 1,
    unitPriceExclVat: 1425.86,
    printedNetAmount: 1425.86,
  },
  {
    lineNumber: 18,
    invoiceDescription: 'D/LAND TUTTI FRUTTI ALTRS',
    categoryName: 'Exotics',
    productName: 'Tutti fruity',
    packetsPurchased: 1,
    unitPriceExclVat: 1425.56,
    printedNetAmount: 1425.56,
  },
  {
    lineNumber: 19,
    invoiceDescription: 'D/land Chocolate 4ltr',
    categoryName: 'Daily Happiness Dose',
    productName: 'Chocolate',
    packetsPurchased: 4,
    unitPriceExclVat: 836.21,
    printedNetAmount: 3344.88,
  },
  {
    lineNumber: 20,
    invoiceDescription: 'D/LAND MINT ALTRS',
    categoryName: 'Exotics',
    productName: 'Mint',
    packetsPurchased: 1,
    unitPriceExclVat: 836.21,
    printedNetAmount: 836.21,
  },
  {
    lineNumber: 21,
    invoiceDescription: 'Amore Biscotti 4ltr',
    categoryName: 'Exotics',
    productName: 'Biskoti',
    packetsPurchased: 1,
    unitPriceExclVat: 1425.56,
    printedNetAmount: 4277.58,
    discrepancyNote: 'Printed net 4,277.58 != 1 x 1,425.56; provisional Qty x Unit Price used',
  },
];

export const GLACIER_811853_EXCLUDED: ExcludedInvoiceItem[] = [
  {
    lineNumber: 16,
    invoiceDescription: 'D/land Lemon Choc Soibet 4ltr',
    quantity: 3,
    unitPriceExclVat: 1425.66,
    printedNetAmount: 4277.58,
    reason: 'Unmatched product — not in POS catalogue',
  },
  {
    lineNumber: 22,
    invoiceDescription: 'D/LAND BLACKISH 4LTR',
    quantity: 1,
    unitPriceExclVat: 1425.86,
    printedNetAmount: 1425.86,
    reason: 'Unmatched product — not in POS catalogue',
  },
  {
    lineNumber: 23,
    invoiceDescription: 'Invoice Rounding',
    quantity: 1,
    unitPriceExclVat: 0.84,
    printedNetAmount: 0.84,
    reason: 'Non-stock invoice rounding adjustment',
  },
];

export function buildGlacierInvoice811853Draft(
  products: Product[],
  suppliers: Array<{ id: string; name: string }>,
  generateUuid: () => string
): PreparedSupplierInvoiceDraft {
  const glacierSupplier = suppliers.find((s) =>
    s.name.toLowerCase().includes('glacier')
  );

  const lines: PreparedInvoicePurchaseLine[] = GLACIER_811853_MATCHED_SPECS.map((spec) => {
    const prod = products.find(
      (p) =>
        p.is_active &&
        p.category_name.toLowerCase() === spec.categoryName.toLowerCase() &&
        p.name.toLowerCase() === spec.productName.toLowerCase()
    );

    const purchaseUnit = prod?.purchase_unit || 'Packet';
    const scoopsPerPacket = Number(prod?.scoops_per_packet || 1);
    const conversionQuestionable = scoopsPerPacket <= 1;
    const conversionWarning = conversionQuestionable
      ? `Conversion rate is ${scoopsPerPacket} scoop/${purchaseUnit} — verify scoops per 4L tub before submitting`
      : null;

    const totalEquivalentScoops = Math.round(spec.packetsPurchased * scoopsPerPacket);
    const subtotal = Number((spec.packetsPurchased * spec.unitPriceExclVat).toFixed(2));
    const vatAmount = Number((subtotal * 0.16).toFixed(2));
    const totalCost = Number((subtotal + vatAmount).toFixed(2));
    const costPerScoop =
      totalEquivalentScoops > 0 ? Number((totalCost / totalEquivalentScoops).toFixed(4)) : 0;

    const supplierName = glacierSupplier?.name || 'Glacier Products Limited';
    return {
      ...spec,
      clientPurchaseId: generateUuid(),
      productId: prod?.id || null,
      matched: Boolean(prod),
      supplierName,
      purchaseUnit,
      scoopsPerPacket,
      conversionQuestionable,
      conversionWarning,
      totalEquivalentScoops,
      subtotal,
      vatAmount,
      totalCost,
      costPerScoop,
      vatTreatment: 'EXCLUSIVE',
      vatRate: 0.16,
      purchaseDate: '2026-11-30',
      notes: `Invoice #811853 - ${spec.invoiceDescription}`,
    };
  });

  return recomputeInvoiceDraftTotals({
    invoiceNumber: '811853',
    supplierName: glacierSupplier?.name || 'Glacier Products Limited',
    supplierId: glacierSupplier?.id || null,
    supplierFound: Boolean(glacierSupplier),
    purchaseDate: '2026-11-30',
    dueDate: '2026-12-14',
    vatTreatment: 'EXCLUSIVE',
    vatRate: 0.16,
    notes: 'Invoice #811853',
    lines,
    excludedItems: GLACIER_811853_EXCLUDED,
    totals: {
      lineCount: 0,
      totalPackets: 0,
      totalEquivalentScoops: 0,
      subtotalExclVat: 0,
      vatAmount: 0,
      totalCostInclVat: 0,
      printedInvoiceNet: 53148.27,
      printedInvoiceVat: 8503.73,
      printedInvoiceGross: 61652.0,
    },
    questionableConversionCount: 0,
    unmatchedProductCount: 0,
  });
}

export function recomputeInvoiceDraftTotals(
  draft: PreparedSupplierInvoiceDraft
): PreparedSupplierInvoiceDraft {
  const totalPackets = draft.lines.reduce((s, l) => s + l.packetsPurchased, 0);
  const totalEquivalentScoops = draft.lines.reduce((s, l) => s + l.totalEquivalentScoops, 0);
  const subtotalExclVat = Number(draft.lines.reduce((s, l) => s + l.subtotal, 0).toFixed(2));
  const vatAmount = Number(draft.lines.reduce((s, l) => s + l.vatAmount, 0).toFixed(2));
  const totalCostInclVat = Number(draft.lines.reduce((s, l) => s + l.totalCost, 0).toFixed(2));

  return {
    ...draft,
    totals: {
      ...draft.totals,
      lineCount: draft.lines.length,
      totalPackets,
      totalEquivalentScoops,
      subtotalExclVat,
      vatAmount,
      totalCostInclVat,
    },
    questionableConversionCount: draft.lines.filter((l) => l.conversionQuestionable).length,
    unmatchedProductCount: draft.lines.filter((l) => !l.matched).length,
  };
}

export function updateInvoiceDraftLine(
  draft: PreparedSupplierInvoiceDraft,
  clientPurchaseId: string,
  patch: { packetsPurchased?: number; subtotal?: number; scoopsPerPacket?: number }
): PreparedSupplierInvoiceDraft {
  const nextLines = draft.lines.map((line) => {
    if (line.clientPurchaseId !== clientPurchaseId) return line;
    const packetsPurchased =
      patch.packetsPurchased !== undefined && patch.packetsPurchased > 0
        ? patch.packetsPurchased
        : line.packetsPurchased;
    const scoopsPerPacket =
      patch.scoopsPerPacket !== undefined && patch.scoopsPerPacket > 0
        ? patch.scoopsPerPacket
        : line.scoopsPerPacket;
    const subtotal =
      patch.subtotal !== undefined && patch.subtotal >= 0
        ? Number(patch.subtotal.toFixed(2))
        : Number((packetsPurchased * line.unitPriceExclVat).toFixed(2));
    const vatAmount = Number((subtotal * line.vatRate).toFixed(2));
    const totalCost = Number((subtotal + vatAmount).toFixed(2));
    const totalEquivalentScoops = Math.round(packetsPurchased * scoopsPerPacket);
    const costPerScoop =
      totalEquivalentScoops > 0 ? Number((totalCost / totalEquivalentScoops).toFixed(4)) : 0;
    const conversionQuestionable = scoopsPerPacket <= 1;
    const conversionWarning = conversionQuestionable
      ? `Conversion rate is ${scoopsPerPacket} scoop/${line.purchaseUnit} — verify scoops per 4L tub before submitting`
      : null;

    return {
      ...line,
      packetsPurchased,
      scoopsPerPacket,
      totalEquivalentScoops,
      subtotal,
      vatAmount,
      totalCost,
      costPerScoop,
      conversionQuestionable,
      conversionWarning,
    };
  });

  return recomputeInvoiceDraftTotals({ ...draft, lines: nextLines });
}

export function removeInvoiceDraftLine(
  draft: PreparedSupplierInvoiceDraft,
  clientPurchaseId: string
): PreparedSupplierInvoiceDraft {
  return recomputeInvoiceDraftTotals({
    ...draft,
    lines: draft.lines.filter((l) => l.clientPurchaseId !== clientPurchaseId),
  });
}
