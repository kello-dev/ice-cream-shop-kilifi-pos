import writeXlsxFile from 'write-excel-file/browser';
import type { Sheet, SheetData, Row, CellObject } from 'write-excel-file/browser';

const KSH_FORMAT = '"KSh" #,##0.00';
const DATE_TIME_FORMAT = 'yyyy-mm-dd hh:mm';
const PCT_FORMAT = '0%';
export const SHOP_TITLE = 'ICE CREAM SHOP KILIFI';

function headerCell(value: string): CellObject {
  return {
    value,
    type: String,
    fontWeight: 'bold',
    backgroundColor: '#FDF2F6',
    textColor: '#4A2C2A',
    borderColor: '#E5D5CE',
    borderStyle: 'thin',
  };
}

function textCell(value: string | null | undefined, bold = false): CellObject {
  return {
    value: value ?? '',
    type: String,
    fontWeight: bold ? 'bold' : undefined,
  };
}

function numCell(value: number | null | undefined, bold = false): CellObject {
  return {
    value: Number(value || 0),
    type: Number,
    fontWeight: bold ? 'bold' : undefined,
  };
}

function kshCell(value: number | null | undefined, bold = false): CellObject {
  return {
    value: Number(Number(value || 0).toFixed(2)),
    type: Number,
    format: KSH_FORMAT,
    fontWeight: bold ? 'bold' : undefined,
  };
}

function pctCell(value: number | null | undefined): CellObject {
  return {
    value: Number(value || 0),
    type: Number,
    format: PCT_FORMAT,
  };
}

function dateCell(value: string | Date | null | undefined): CellObject {
  if (!value) return textCell('');
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return textCell(String(value));
  return {
    value: d,
    type: Date,
    format: DATE_TIME_FORMAT,
  };
}

export interface ReportInfoItem {
  label: string;
  value: string | Date;
}

/**
 * Reusable branded worksheet builder ensuring every exported sheet displays:
 * 1. Merged bold shop heading ("ICE CREAM SHOP KILIFI")
 * 2. Merged bold report title (e.g. "PURCHASES REPORT")
 * 3. Report metadata rows (date range, generated timestamp, filters, status)
 * 4. Blank spacer row before table headers (with frozen header row)
 */
export function buildBrandedSheet(opts: {
  sheet: string;
  reportTitle: string;
  columns: Array<{ width?: number }>;
  infoRows: ReportInfoItem[];
  bodyRows: SheetData;
  freezeAtBodyRowIndex?: number; // 0-based index within bodyRows (default 0 = first row of bodyRows)
}): Sheet<Blob> {
  const span = Math.max(2, opts.columns.length);
  const padRest = (count: number) => Array.from({ length: Math.max(0, count) }, () => null);

  const shopRow: Row = [
    {
      value: SHOP_TITLE,
      type: String,
      fontWeight: 'bold',
      fontSize: 16,
      textColor: '#4A2C2A',
      backgroundColor: '#FCE7F3',
      align: 'center',
      alignVertical: 'center',
      height: 28,
      columnSpan: span,
    },
    ...padRest(span - 1),
  ];

  const titleRow: Row = [
    {
      value: opts.reportTitle,
      type: String,
      fontWeight: 'bold',
      fontSize: 12,
      textColor: '#BE185D',
      backgroundColor: '#FDF2F6',
      align: 'center',
      alignVertical: 'center',
      height: 22,
      columnSpan: span,
    },
    ...padRest(span - 1),
  ];

  const metaRows: Row[] = opts.infoRows.map((info) => {
    const valCell: CellObject =
      info.value instanceof Date
        ? { ...dateCell(info.value), columnSpan: span - 1 }
        : { ...textCell(String(info.value)), columnSpan: span - 1 };
    return [textCell(info.label, true), valCell, ...padRest(span - 2)];
  });

  const spacerRow: Row = [];
  const prefixCount = 2 + metaRows.length + 1; // shop + title + meta + spacer
  const freezeOffset = opts.freezeAtBodyRowIndex ?? 0;

  return {
    sheet: opts.sheet,
    data: [shopRow, titleRow, ...metaRows, spacerRow, ...opts.bodyRows],
    columns: opts.columns,
    stickyRowsCount: prefixCount + freezeOffset + 1,
  };
}

async function downloadXlsx(sheets: Sheet<Blob>[], fileName: string): Promise<void> {
  await writeXlsxFile(sheets).toFile(fileName);
}

export interface PurchaseExportMeta {
  shopName?: string;
  dateRangeLabel: string;
  supplierFilterLabel: string;
  productFilterLabel: string;
  isOffline: boolean;
  lastSyncedAt: string | null;
  pendingOfflineCount: number;
}

export function buildPurchasesSheets(
  purchases: any[],
  auditHistory: any[],
  meta: PurchaseExportMeta
): Sheet<Blob>[] {
  const generatedAt = new Date();
  const statusLabel = meta.isOffline
    ? `OFFLINE DATA (Locally cached + ${meta.pendingOfflineCount} pending sync)`
    : meta.pendingOfflineCount > 0
    ? `ONLINE + ${meta.pendingOfflineCount} pending offline`
    : 'ONLINE (Live Server Data)';

  const commonInfo: ReportInfoItem[] = [
    { label: 'Report Period', value: meta.dateRangeLabel },
    { label: 'Generated At', value: generatedAt },
    { label: 'Supplier Filter', value: meta.supplierFilterLabel },
    { label: 'Product Filter', value: meta.productFilterLabel },
    { label: 'Status / Source', value: statusLabel },
    {
      label: 'Last Synchronised',
      value: meta.lastSyncedAt ? new Date(meta.lastSyncedAt) : 'Not yet synced',
    },
  ];

  const purchaseHeaders: Row = [
    headerCell('Purchase Reference'),
    headerCell('Date & Time'),
    headerCell('Supplier'),
    headerCell('Category'),
    headerCell('Product'),
    headerCell('Quantity'),
    headerCell('Unit of Measure'),
    headerCell('Scoops / Unit'),
    headerCell('Total Scoops'),
    headerCell('Unit Purchase Cost (KSh)'),
    headerCell('Subtotal (KSh)'),
    headerCell('VAT Category'),
    headerCell('VAT %'),
    headerCell('VAT Amount (KSh)'),
    headerCell('Total Purchase Cost (KSh)'),
    headerCell('Recorded By'),
    headerCell('Status'),
    headerCell('Approval / Edit Info'),
  ];

  let sumQty = 0;
  let sumScoops = 0;
  let sumSubtotal = 0;
  let sumVat = 0;
  let sumTotal = 0;

  const purchaseRows: Row[] = purchases.map((p) => {
    const qty = Number(p.packets_purchased || 0);
    const rate = Number(p.scoops_per_packet_snapshot || 1);
    const scoops = Number(p.total_scoops_received || Math.round(qty * rate));
    const subtotal = Number(p.subtotal ?? p.total_cost ?? 0);
    const vatRate = Number(p.vat_rate ?? 0);
    const vatAmount = Number(p.vat_amount ?? 0);
    const totalCost = Number(p.total_cost ?? 0);
    const unitCost = qty > 0 ? subtotal / qty : 0;
    const isPendingSync = Boolean(p.is_offline_pending);
    const rowStatus = isPendingSync
      ? 'PENDING SYNC (OFFLINE)'
      : p.edited_at
      ? 'EDITED'
      : 'RECORDED';
    const editInfo = p.edited_at
      ? `Edited by ${p.edited_by_name || 'Supervisor'} on ${new Date(p.edited_at).toLocaleString()} (${p.edit_reason || 'Correction'})`
      : isPendingSync
      ? 'Queued offline awaiting server sync'
      : 'Approved / Recorded';

    sumQty += qty;
    sumScoops += scoops;
    sumSubtotal += subtotal;
    sumVat += vatAmount;
    sumTotal += totalCost;

    return [
      textCell(p.id || p.client_purchase_id || 'OFFLINE'),
      dateCell(p.purchase_date || p.created_at),
      textCell(p.supplier_name || 'Direct / No Supplier'),
      textCell(p.category_name || ''),
      textCell(p.product_name || ''),
      numCell(qty),
      textCell(p.purchase_unit || 'Packet'),
      numCell(rate),
      numCell(scoops),
      kshCell(unitCost),
      kshCell(subtotal),
      textCell(p.vat_treatment || 'EXEMPT'),
      pctCell(vatRate),
      kshCell(vatAmount),
      kshCell(totalCost),
      textCell(p.actor_name || 'Staff'),
      textCell(rowStatus),
      textCell(editInfo),
    ];
  });

  const totalsRow: Row = [
    textCell('TOTALS', true),
    textCell(`${purchases.length} records`, true),
    textCell(''),
    textCell(''),
    textCell(''),
    numCell(sumQty, true),
    textCell(''),
    textCell(''),
    numCell(sumScoops, true),
    textCell(''),
    kshCell(sumSubtotal, true),
    textCell(''),
    textCell(''),
    kshCell(sumVat, true),
    kshCell(sumTotal, true),
    textCell(''),
    textCell(''),
    textCell(''),
  ];

  // Summary groups
  const vatGroups: Record<string, { count: number; sub: number; vat: number; total: number }> = {};
  const supplierGroups: Record<string, { count: number; total: number }> = {};
  for (const p of purchases) {
    const vt = p.vat_treatment || 'EXEMPT';
    if (!vatGroups[vt]) vatGroups[vt] = { count: 0, sub: 0, vat: 0, total: 0 };
    vatGroups[vt].count += 1;
    vatGroups[vt].sub += Number(p.subtotal ?? p.total_cost ?? 0);
    vatGroups[vt].vat += Number(p.vat_amount ?? 0);
    vatGroups[vt].total += Number(p.total_cost ?? 0);

    const sup = p.supplier_name || 'Direct / No Supplier';
    if (!supplierGroups[sup]) supplierGroups[sup] = { count: 0, total: 0 };
    supplierGroups[sup].count += 1;
    supplierGroups[sup].total += Number(p.total_cost ?? 0);
  }

  const summaryBody: SheetData = [
    [headerCell('Metric'), headerCell('Value')],
    [textCell('Total Matching Records'), numCell(purchases.length, true)],
    [textCell('Total Subtotal (excl. VAT)'), kshCell(sumSubtotal, true)],
    [textCell('Total 16% VAT'), kshCell(sumVat, true)],
    [textCell('Total Purchase Cost (incl. VAT)'), kshCell(sumTotal, true)],
    [],
    [
      headerCell('VAT Category'),
      headerCell('Count'),
      headerCell('Subtotal (KSh)'),
      headerCell('VAT Amount (KSh)'),
      headerCell('Total Cost (KSh)'),
    ],
    ...Object.entries(vatGroups).map(([vt, g]) => [
      textCell(vt),
      numCell(g.count),
      kshCell(g.sub),
      kshCell(g.vat),
      kshCell(g.total),
    ]),
    [],
    [headerCell('Supplier'), headerCell('Purchases'), headerCell('Total Cost (KSh)')],
    ...Object.entries(supplierGroups).map(([sup, g]) => [
      textCell(sup),
      numCell(g.count),
      kshCell(g.total),
    ]),
  ];

  const auditHeaders: Row = [
    headerCell('Timestamp'),
    headerCell('Purchase ID'),
    headerCell('Action'),
    headerCell('Actor'),
    headerCell('Details / Edit Reason'),
  ];
  const auditRows: Row[] =
    auditHistory.length > 0
      ? auditHistory.map((a) => [
          dateCell(a.created_at),
          textCell(a.entity_id || ''),
          textCell(a.action || ''),
          textCell(a.actor_name || 'System'),
          textCell(
            a.details?.edit_reason
              ? `Reason: ${a.details.edit_reason} | Before KSh ${a.details.before?.total_cost ?? ''} -> After KSh ${a.details.after?.total_cost ?? ''}`
              : JSON.stringify(a.details || {})
          ),
        ])
      : [[textCell('No edit or audit history records for this filter range (or exported offline).')]];

  return [
    buildBrandedSheet({
      sheet: 'Purchases',
      reportTitle: 'PURCHASES REPORT',
      infoRows: commonInfo,
      bodyRows: [purchaseHeaders, ...purchaseRows, totalsRow],
      columns: [
        { width: 36 },
        { width: 18 },
        { width: 22 },
        { width: 16 },
        { width: 24 },
        { width: 12 },
        { width: 14 },
        { width: 14 },
        { width: 14 },
        { width: 22 },
        { width: 18 },
        { width: 14 },
        { width: 10 },
        { width: 18 },
        { width: 22 },
        { width: 20 },
        { width: 22 },
        { width: 42 },
      ],
    }),
    buildBrandedSheet({
      sheet: 'Summary',
      reportTitle: 'PURCHASES SUMMARY',
      infoRows: commonInfo,
      bodyRows: summaryBody,
      columns: [{ width: 34 }, { width: 28 }, { width: 20 }, { width: 20 }, { width: 20 }],
    }),
    buildBrandedSheet({
      sheet: 'Audit & Edit History',
      reportTitle: 'PURCHASE AUDIT & EDIT HISTORY',
      infoRows: commonInfo,
      bodyRows: [auditHeaders, ...auditRows],
      columns: [{ width: 18 }, { width: 36 }, { width: 26 }, { width: 20 }, { width: 60 }],
    }),
  ];
}

export async function exportPurchasesWorkbook(
  purchases: any[],
  auditHistory: any[],
  meta: PurchaseExportMeta
): Promise<void> {
  const stamp = new Date().toISOString().slice(0, 10);
  await downloadXlsx(buildPurchasesSheets(purchases, auditHistory, meta), `kilifi-pos-purchases-${stamp}.xlsx`);
}

export function buildSalesReportSheets(
  sales: any[],
  meta: { dateRangeLabel: string; isOffline: boolean; lastSyncedAt: string | null }
): Sheet<Blob>[] {
  const generatedAt = new Date();
  const statusSource = meta.isOffline ? 'OFFLINE DATA (Locally cached + pending)' : 'ONLINE (Live Server)';
  const infoRows: ReportInfoItem[] = [
    { label: 'Report Period', value: meta.dateRangeLabel },
    { label: 'Generated At', value: generatedAt },
    { label: 'Status / Source', value: statusSource },
    {
      label: 'Last Synchronised',
      value: meta.lastSyncedAt ? new Date(meta.lastSyncedAt) : 'Not yet synced',
    },
  ];

  const headers: Row = [
    headerCell('Receipt #'),
    headerCell('Sold At'),
    headerCell('Terminal'),
    headerCell('Cashier'),
    headerCell('Subtotal (KSh)'),
    headerCell('Discount (KSh)'),
    headerCell('Tax (KSh)'),
    headerCell('Total (KSh)'),
    headerCell('Status'),
    headerCell('Payment Methods'),
    headerCell('Sync Status'),
  ];

  let sumSubtotal = 0;
  let sumDiscount = 0;
  let sumTax = 0;
  let sumTotal = 0;
  const rows: Row[] = sales.map((s) => {
    const sub = Number(s.subtotal || 0);
    const disc = Number(s.discount_amount || 0);
    const tax = Number(s.tax_amount || 0);
    const total = Number(s.total_amount || 0);
    sumSubtotal += sub;
    sumDiscount += disc;
    sumTax += tax;
    sumTotal += total;
    const methods = Array.isArray(s.payments)
      ? s.payments.map((p: any) => `${p.method} (${p.status})`).join(', ')
      : s.payment_method || '';
    return [
      textCell(s.receipt_number || s.client_tx_id),
      dateCell(s.sold_at || s.created_at),
      textCell(s.terminal_id || ''),
      textCell(s.cashier_name || ''),
      kshCell(sub),
      kshCell(disc),
      kshCell(tax),
      kshCell(total),
      textCell(s.status || ''),
      textCell(methods),
      textCell(s.sync_status || (s.created_offline ? 'PENDING SYNC' : 'SYNCED')),
    ];
  });

  const totalsRow: Row = [
    textCell('TOTALS', true),
    textCell(`${sales.length} sales`, true),
    textCell(''),
    textCell(''),
    kshCell(sumSubtotal, true),
    kshCell(sumDiscount, true),
    kshCell(sumTax, true),
    kshCell(sumTotal, true),
    textCell(''),
    textCell(''),
    textCell(''),
  ];

  const summaryBody: SheetData = [
    [headerCell('Metric'), headerCell('Value')],
    [textCell('Total Sales Count'), numCell(sales.length, true)],
    [textCell('Total Subtotal'), kshCell(sumSubtotal, true)],
    [textCell('Total Discounts'), kshCell(sumDiscount, true)],
    [textCell('Total Tax'), kshCell(sumTax, true)],
    [textCell('Total Sales Value'), kshCell(sumTotal, true)],
  ];

  return [
    buildBrandedSheet({
      sheet: 'Sales',
      reportTitle: 'SALES REPORT',
      infoRows,
      bodyRows: [headers, ...rows, totalsRow],
      columns: [
        { width: 26 },
        { width: 18 },
        { width: 14 },
        { width: 20 },
        { width: 16 },
        { width: 16 },
        { width: 14 },
        { width: 16 },
        { width: 18 },
        { width: 32 },
        { width: 18 },
      ],
    }),
    buildBrandedSheet({
      sheet: 'Summary',
      reportTitle: 'SALES SUMMARY',
      infoRows,
      bodyRows: summaryBody,
      columns: [{ width: 30 }, { width: 34 }],
    }),
  ];
}

export async function exportSalesReportWorkbook(
  sales: any[],
  meta: { dateRangeLabel: string; isOffline: boolean; lastSyncedAt: string | null }
): Promise<void> {
  await downloadXlsx(
    buildSalesReportSheets(sales, meta),
    `kilifi-pos-sales-${new Date().toISOString().slice(0, 10)}.xlsx`
  );
}

export function buildExpendituresSheets(
  expenditures: any[],
  meta: {
    dateRangeLabel: string;
    statusFilterLabel?: string;
    isOffline: boolean;
    lastSyncedAt: string | null;
  }
): Sheet<Blob>[] {
  const generatedAt = new Date();
  const infoRows: ReportInfoItem[] = [
    { label: 'Report Period', value: meta.dateRangeLabel },
    { label: 'Status Filter', value: meta.statusFilterLabel || 'ALL' },
    { label: 'Generated At', value: generatedAt },
    {
      label: 'Data Source',
      value: meta.isOffline ? 'OFFLINE DATA (Locally cached + pending)' : 'ONLINE (Live Server)',
    },
    {
      label: 'Last Synchronised',
      value: meta.lastSyncedAt ? new Date(meta.lastSyncedAt) : 'Not yet synced',
    },
  ];

  const headers: Row = [
    headerCell('Submitted At'),
    headerCell('Category'),
    headerCell('Description'),
    headerCell('Quantity'),
    headerCell('Unit'),
    headerCell('Unit Cost (KSh)'),
    headerCell('Total Cost (KSh)'),
    headerCell('Purchased By'),
    headerCell('Receipt Ref'),
    headerCell('Approval Status'),
    headerCell('Reviewed By'),
  ];

  let sumApproved = 0;
  let sumPending = 0;
  let sumAll = 0;
  const rows: Row[] = expenditures.map((e) => {
    const tot = Number(e.total_cost || 0);
    sumAll += tot;
    if (e.status === 'APPROVED') sumApproved += tot;
    if (e.status === 'PENDING_APPROVAL' || e.is_offline_pending) sumPending += tot;
    return [
      dateCell(e.submitted_at),
      textCell(e.category),
      textCell(e.description),
      numCell(e.quantity),
      textCell(e.unit_of_measure),
      kshCell(e.unit_cost),
      kshCell(tot),
      textCell(e.purchased_by_name),
      textCell(e.receipt_reference || ''),
      textCell(e.is_offline_pending ? 'PENDING SYNC (UNAPPROVED)' : e.status),
      textCell(e.reviewed_by_name || ''),
    ];
  });

  const totalsRow: Row = [
    textCell('TOTALS', true),
    textCell(`${expenditures.length} records`, true),
    textCell(''),
    textCell(''),
    textCell(''),
    textCell(''),
    kshCell(sumAll, true),
    textCell(''),
    textCell(''),
    textCell(''),
    textCell(''),
  ];

  const summaryBody: SheetData = [
    [headerCell('Metric'), headerCell('Value')],
    [textCell('Total Records'), numCell(expenditures.length, true)],
    [textCell('Total Approved Expenditures'), kshCell(sumApproved, true)],
    [textCell('Total Pending Approval'), kshCell(sumPending, true)],
    [textCell('Total All Recorded Expenditures'), kshCell(sumAll, true)],
  ];

  return [
    buildBrandedSheet({
      sheet: 'Expenditures',
      reportTitle: 'DAILY EXPENDITURE REPORT',
      infoRows,
      bodyRows: [headers, ...rows, totalsRow],
      columns: [
        { width: 18 },
        { width: 20 },
        { width: 28 },
        { width: 12 },
        { width: 12 },
        { width: 16 },
        { width: 18 },
        { width: 20 },
        { width: 18 },
        { width: 24 },
        { width: 20 },
      ],
    }),
    buildBrandedSheet({
      sheet: 'Summary',
      reportTitle: 'DAILY EXPENDITURE SUMMARY',
      infoRows,
      bodyRows: summaryBody,
      columns: [{ width: 34 }, { width: 34 }],
    }),
  ];
}

export async function exportExpendituresWorkbook(
  expenditures: any[],
  meta: {
    dateRangeLabel: string;
    statusFilterLabel?: string;
    isOffline: boolean;
    lastSyncedAt: string | null;
  }
): Promise<void> {
  await downloadXlsx(
    buildExpendituresSheets(expenditures, meta),
    `kilifi-pos-expenditures-${new Date().toISOString().slice(0, 10)}.xlsx`
  );
}

export function buildInHouseSheets(
  records: any[],
  meta: { isOffline: boolean; lastSyncedAt: string | null; statusFilterLabel?: string }
): Sheet<Blob>[] {
  const generatedAt = new Date();
  const infoRows: ReportInfoItem[] = [
    { label: 'Status Filter', value: meta.statusFilterLabel || 'ALL' },
    { label: 'Generated At', value: generatedAt },
    {
      label: 'Data Source',
      value: meta.isOffline ? 'OFFLINE DATA (Locally cached)' : 'ONLINE (Live Server)',
    },
    {
      label: 'Last Synchronised',
      value: meta.lastSyncedAt ? new Date(meta.lastSyncedAt) : 'Not yet synced',
    },
  ];

  const headers: Row = [
    headerCell('Receipt #'),
    headerCell('Date & Time'),
    headerCell('Responsible Person'),
    headerCell('Cashier'),
    headerCell('Original Value (KSh)'),
    headerCell('Paid Amount (KSh)'),
    headerCell('Outstanding Balance (KSh)'),
    headerCell('Status'),
  ];

  let sumOrig = 0;
  let sumPaid = 0;
  let sumOut = 0;
  const rows: Row[] = records.map((r) => {
    const orig = Number(r.amount || 0);
    const paid = Number(r.in_house_amount_paid || 0);
    const out = Number(r.outstanding_balance ?? Math.max(orig - paid, 0));
    sumOrig += orig;
    sumPaid += paid;
    sumOut += out;
    return [
      textCell(r.receipt_number || ''),
      dateCell(r.sold_at || r.created_at),
      textCell(r.in_house_person || ''),
      textCell(r.cashier_name || ''),
      kshCell(orig),
      kshCell(paid),
      kshCell(out),
      textCell(r.is_offline_pending ? 'PENDING SYNC' : r.in_house_status || 'UNPAID'),
    ];
  });

  const totalsRow: Row = [
    textCell('TOTALS', true),
    textCell(`${records.length} accounts`, true),
    textCell(''),
    textCell(''),
    kshCell(sumOrig, true),
    kshCell(sumPaid, true),
    kshCell(sumOut, true),
    textCell(''),
  ];

  return [
    buildBrandedSheet({
      sheet: 'In-House Accounts',
      reportTitle: 'IN-HOUSE ACCOUNTS REPORT',
      infoRows,
      bodyRows: [headers, ...rows, totalsRow],
      columns: [
        { width: 26 },
        { width: 18 },
        { width: 22 },
        { width: 20 },
        { width: 20 },
        { width: 18 },
        { width: 24 },
        { width: 18 },
      ],
    }),
  ];
}

export async function exportInHouseWorkbook(
  records: any[],
  meta: { isOffline: boolean; lastSyncedAt: string | null; statusFilterLabel?: string }
): Promise<void> {
  await downloadXlsx(
    buildInHouseSheets(records, meta),
    `kilifi-pos-in-house-${new Date().toISOString().slice(0, 10)}.xlsx`
  );
}

export function buildStockReportSheets(
  stockRows: any[],
  meta: { dateRangeLabel: string; isOffline: boolean; lastSyncedAt: string | null; pendingCount?: number }
): Sheet<Blob>[] {
  const generatedAt = new Date();
  const pendingCount = Number(meta.pendingCount || 0);
  const incompleteCount = stockRows.filter((r) => r.reconstruction_status === 'INCOMPLETE_HISTORY').length;
  const statusSource = meta.isOffline
    ? 'OFFLINE DATA (Locally cached + pending)'
    : pendingCount > 0
      ? `ONLINE (Live Server + ${pendingCount} Unsynced Pending)`
      : 'ONLINE (Live Server)';
  const infoRows: ReportInfoItem[] = [
    { label: 'Report Period', value: meta.dateRangeLabel },
    { label: 'Generated At', value: generatedAt },
    { label: 'Status / Source', value: statusSource },
    { label: 'Pending Synchronisation', value: `${pendingCount} unsynchronised offline transaction(s)` },
    {
      label: 'Last Synchronised',
      value: meta.lastSyncedAt ? new Date(meta.lastSyncedAt) : 'Not yet synced',
    },
  ];
  if (incompleteCount > 0) {
    infoRows.push({
      label: 'History Integrity Warning',
      value: `WARNING: ${incompleteCount} product(s) have INCOMPLETE_HISTORY — pre-ledger movements are missing and historical balances cannot be fully verified.`,
    });
  }

  const headers: Row = [
    headerCell('Product'),
    headerCell('Category'),
    headerCell('Unit'),
    headerCell('Opening Stock'),
    headerCell('Purchased Qty'),
    headerCell('Sold Qty'),
    headerCell('Adjustments'),
    headerCell('Closing / Remaining Stock'),
    headerCell('Stock Status'),
    headerCell('Reconstruction Status'),
    headerCell('Reconstruction Note'),
  ];

  const unitTotals = new Map<string, { opening: number; purchased: number; sold: number; adjustments: number; closing: number }>();

  const rows: Row[] = stockRows.map((r) => {
    const unit = String(r.unit || r.consumption_unit || 'Scoop');
    const isIncomplete = r.reconstruction_status === 'INCOMPLETE_HISTORY';
    const hasMissingOpening = isIncomplete || r.opening_stock === null || r.opening_stock === undefined;
    const opening = hasMissingOpening ? 0 : Number(r.opening_stock);
    const purchased = Number(r.purchased_qty || 0);
    const sold = Number(r.sold_qty || 0);
    const adjustments = Number(r.adjustments || 0);
    const closing = Number(r.closing_stock ?? r.current_stock ?? 0);

    const prev = unitTotals.get(unit) || { opening: 0, purchased: 0, sold: 0, adjustments: 0, closing: 0 };
    unitTotals.set(unit, {
      opening: prev.opening + opening,
      purchased: prev.purchased + purchased,
      sold: prev.sold + sold,
      adjustments: prev.adjustments + adjustments,
      closing: prev.closing + closing,
    });

    const threshold = Number(r.low_stock_threshold ?? 0);
    const stockStatus =
      r.status ||
      (closing <= 0
        ? 'OUT OF STOCK'
        : threshold > 0 && closing <= threshold
          ? 'LOW STOCK'
          : 'IN STOCK');
    const reconStatus = r.reconstruction_status === 'INCOMPLETE_HISTORY' ? 'INCOMPLETE_HISTORY' : 'COMPLETE';
    const reconNote = String(r.reconstruction_note || '');

    return [
      textCell(r.is_active === false ? `${r.product_name || ''} (Archived)` : r.product_name || ''),
      textCell(r.category_name || ''),
      textCell(unit),
      hasMissingOpening ? textCell('UNVERIFIED') : numCell(opening),
      numCell(purchased),
      numCell(sold),
      numCell(adjustments),
      numCell(closing, true),
      textCell(stockStatus),
      textCell(reconStatus),
      textCell(reconNote),
    ];
  });

  const summaryBody: SheetData = [
    [
      headerCell('Stock Unit'),
      headerCell('Opening Stock'),
      headerCell('Purchased Qty'),
      headerCell('Sold Qty'),
      headerCell('Adjustments'),
      headerCell('Closing / Remaining Stock'),
    ],
    ...Array.from(unitTotals.entries()).map(([unit, t]) => [
      textCell(unit, true),
      numCell(t.opening),
      numCell(t.purchased),
      numCell(t.sold),
      numCell(t.adjustments),
      numCell(t.closing, true),
    ]),
  ];

  return [
    buildBrandedSheet({
      sheet: 'Stock & Inventory',
      reportTitle: 'STOCK & INVENTORY BALANCE REPORT',
      infoRows,
      bodyRows: [headers, ...rows],
      columns: [
        { width: 26 },
        { width: 22 },
        { width: 12 },
        { width: 16 },
        { width: 16 },
        { width: 14 },
        { width: 14 },
        { width: 24 },
        { width: 16 },
        { width: 22 },
        { width: 42 },
      ],
    }),
    buildBrandedSheet({
      sheet: 'Stock Summary by Unit',
      reportTitle: 'STOCK SUMMARY BY UNIT',
      infoRows,
      bodyRows: summaryBody,
      columns: [
        { width: 18 },
        { width: 16 },
        { width: 16 },
        { width: 14 },
        { width: 14 },
        { width: 24 },
      ],
    }),
  ];
}

export async function exportStockReportWorkbook(
  stockRows: any[],
  meta: { dateRangeLabel: string; isOffline: boolean; lastSyncedAt: string | null; pendingCount?: number }
): Promise<void> {
  await downloadXlsx(
    buildStockReportSheets(stockRows, meta),
    `kilifi-pos-stock-${new Date().toISOString().slice(0, 10)}.xlsx`
  );
}
