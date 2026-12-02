import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import {
  buildExpendituresSheets,
  buildInHouseSheets,
  buildPurchasesSheets,
  buildSalesReportSheets,
  buildStockReportSheets,
} from '../../../client/src/utils/excelExport.js';
import { prepareStockReportExportData } from '../../../client/src/utils/stockReportSync.js';

const require = createRequire(import.meta.url);
const writeXlsxFileNode = require('../../../client/node_modules/write-excel-file/node/index.cjs');

/**
 * Minimal pure-Node ZIP/OOXML reader to inspect actual generated .xlsx files.
 */
function readXlsxEntries(filePath: string): Record<string, string> {
  const buf = fs.readFileSync(filePath);
  const entries: Record<string, string> = {};
  let offset = 0;

  while (offset + 30 <= buf.length) {
    const sig = buf.readUInt32LE(offset);
    if (sig !== 0x04034b50) break; // Local file header signature

    const compression = buf.readUInt16LE(offset + 8);
    const compressedSize = buf.readUInt32LE(offset + 18);
    const fileNameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const name = buf.subarray(nameStart, nameStart + fileNameLen).toString('utf8');
    const dataStart = nameStart + fileNameLen + extraLen;

    // Handle data descriptor (bit 3) if compressedSize === 0
    let dataEnd = dataStart + compressedSize;
    if ((buf.readUInt16LE(offset + 6) & 0x08) !== 0 && compressedSize === 0) {
      const nextSig = buf.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]), dataStart);
      const cdSig = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), dataStart);
      const ddSig = buf.indexOf(Buffer.from([0x50, 0x4b, 0x07, 0x08]), dataStart);
      dataEnd = ddSig !== -1 ? ddSig : nextSig !== -1 ? nextSig : cdSig;
    }

    const rawSlice = buf.subarray(dataStart, dataEnd);
    let content = '';
    try {
      if (compression === 0) {
        content = rawSlice.toString('utf8');
      } else if (compression === 8) {
        content = zlib.inflateRawSync(rawSlice).toString('utf8');
      }
    } catch {
      content = '';
    }
    entries[name] = content;

    offset = dataEnd;
    if ((buf.readUInt16LE(offset - dataEnd) & 0) === 0 && buf.subarray(offset, offset + 4).equals(Buffer.from([0x50, 0x4b, 0x07, 0x08]))) {
      offset += 16;
    }
    if (buf.readUInt32LE(offset) !== 0x04034b50) {
      const nextLocal = buf.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]), dataStart);
      if (nextLocal !== -1) offset = nextLocal;
      else break;
    }
  }
  return entries;
}

async function generateAndParseWorkbook(sheets: any[], fileName: string) {
  const outPath = path.join(os.tmpdir(), `${Date.now()}-${fileName}`);
  await writeXlsxFileNode(sheets).toFile(outPath);
  expect(fs.existsSync(outPath)).toBe(true);
  const stat = fs.statSync(outPath);
  expect(stat.size).toBeGreaterThan(1000);
  const entries = readXlsxEntries(outPath);
  fs.unlinkSync(outPath);
  return entries;
}

describe('Real .xlsx Workbook Generation & OOXML Content Verification', () => {
  it('generates and verifies Purchases, Sales, Daily Expenditures, In-House Accounts, and Stock & Inventory .xlsx files', async () => {
    // 1. Purchases (.xlsx)
    const purchasesSheets = buildPurchasesSheets(
      [
        {
          purchase_date: '2026-12-01T09:00:00.000Z',
          product_name: 'Water 500ml',
          category_name: 'Beverages & Water',
          supplier_name: 'Kilifi Water Co',
          packets_purchased: 10,
          purchase_unit: 'Bottle',
          scoops_per_packet_snapshot: 1,
          total_scoops_received: 10,
          vat_mode: 'EXEMPT',
          vat_rate: 0,
          net_cost: 250,
          vat_amount: 0,
          total_cost: 250,
          actor_name: 'Admin',
        },
        {
          purchase_date: '2026-12-01T10:00:00.000Z',
          product_name: 'Vanilla',
          category_name: 'Daily Happiness Dose',
          supplier_name: 'Dairy Ltd',
          packets_purchased: 2,
          purchase_unit: 'Packet',
          scoops_per_packet_snapshot: 20,
          total_scoops_received: 40,
          vat_mode: 'EXCLUSIVE',
          vat_rate: 16,
          net_cost: 1000,
          vat_amount: 160,
          total_cost: 1160,
          actor_name: 'Admin',
        },
      ],
      [],
      {
        dateRangeLabel: '2026-12-01 to 2026-12-01',
        supplierFilterLabel: 'All Suppliers',
        productFilterLabel: 'All Products',
        isOffline: false,
        lastSyncedAt: '2026-12-01T10:05:00.000Z',
      }
    );
    const purXml = await generateAndParseWorkbook(purchasesSheets, 'purchases.xlsx');
    expect(purXml['xl/workbook.xml']).toContain('Purchases');
    expect(purXml['xl/workbook.xml']).toContain('Summary');
    expect(purXml['xl/workbook.xml']).toContain('Audit &amp; Edit History');
    const purAll = Object.values(purXml).join('\n');
    expect(purAll).toContain('ICE CREAM SHOP KILIFI');
    expect(purAll).toContain('PURCHASES REPORT');
    expect(purAll).toContain('Water 500ml');
    expect(purAll).toContain('Bottle');
    expect(purAll).toContain('1410');

    // 2. Sales (.xlsx) with OFFLINE DATA identification
    const salesSheets = buildSalesReportSheets(
      [
        {
          receipt_number: 'KLF-OFF-001',
          sold_at: '2026-12-01T11:00:00.000Z',
          terminal_id: 'T1',
          cashier_name: 'Cashier 1',
          subtotal: 150,
          discount_amount: 0,
          tax_amount: 0,
          total_amount: 150,
          status: 'COMPLETED',
          payment_method: 'CASH',
          sync_status: 'PENDING SYNC',
        },
      ],
      {
        dateRangeLabel: '2026-12-01 to 2026-12-01',
        isOffline: true,
        lastSyncedAt: '2026-12-01T08:00:00.000Z',
      }
    );
    const salesXml = await generateAndParseWorkbook(salesSheets, 'sales.xlsx');
    expect(salesXml['xl/workbook.xml']).toContain('Sales');
    expect(salesXml['xl/workbook.xml']).toContain('Summary');
    const salesAll = Object.values(salesXml).join('\n');
    expect(salesAll).toContain('ICE CREAM SHOP KILIFI');
    expect(salesAll).toContain('SALES REPORT');
    expect(salesAll).toContain('OFFLINE DATA (Locally cached + pending)');
    expect(salesAll).toContain('KLF-OFF-001');
    expect(salesAll).toContain('150');

    // 3. Daily Expenditures (.xlsx)
    const expSheets = buildExpendituresSheets(
      [
        {
          submitted_at: '2026-12-01T12:00:00.000Z',
          category: 'Supplies',
          description: 'Ice Bags',
          quantity: 2,
          unit_of_measure: 'Bag',
          unit_cost: 100,
          total_cost: 200,
          purchased_by_name: 'Admin',
          status: 'APPROVED',
        },
      ],
      {
        dateRangeLabel: '2026-12-01 to 2026-12-01',
        statusFilterLabel: 'APPROVED',
        isOffline: false,
        lastSyncedAt: '2026-12-01T12:05:00.000Z',
      }
    );
    const expXml = await generateAndParseWorkbook(expSheets, 'expenditures.xlsx');
    expect(expXml['xl/workbook.xml']).toContain('Expenditures');
    expect(expXml['xl/workbook.xml']).toContain('Summary');
    const expAll = Object.values(expXml).join('\n');
    expect(expAll).toContain('ICE CREAM SHOP KILIFI');
    expect(expAll).toContain('DAILY EXPENDITURE REPORT');
    expect(expAll).toContain('Ice Bags');
    expect(expAll).toContain('200');

    // 4. In-House Accounts (.xlsx)
    const ihSheets = buildInHouseSheets(
      [
        {
          receipt_number: 'KLF-IH-001',
          sold_at: '2026-12-01T13:00:00.000Z',
          in_house_person: 'Staff Member',
          amount: 300,
          in_house_amount_paid: 100,
          in_house_status: 'UNPAID',
        },
      ],
      {
        isOffline: false,
        lastSyncedAt: '2026-12-01T13:05:00.000Z',
        statusFilterLabel: 'UNPAID',
      }
    );
    const ihXml = await generateAndParseWorkbook(ihSheets, 'in-house.xlsx');
    expect(ihXml['xl/workbook.xml']).toContain('In-House Accounts');
    const ihAll = Object.values(ihXml).join('\n');
    expect(ihAll).toContain('ICE CREAM SHOP KILIFI');
    expect(ihAll).toContain('IN-HOUSE ACCOUNTS REPORT');
    expect(ihAll).toContain('Staff Member');
    expect(ihAll).toContain('300');
    expect(ihAll).toContain('200'); // Outstanding

    // 5. Stock & Inventory (.xlsx) distinguishing Scoops vs Bottles
    const stockSheets = buildStockReportSheets(
      [
        {
          product_name: 'Vanilla',
          category_name: 'Daily Happiness Dose',
          unit: 'Scoop',
          opening_stock: 23,
          purchased_qty: 0,
          sold_qty: 2,
          adjustments: 0,
          closing_stock: 21,
        },
        {
          product_name: 'Water 500ml',
          category_name: 'Beverages & Water',
          unit: 'Bottle',
          opening_stock: 29,
          purchased_qty: 0,
          sold_qty: 1,
          adjustments: 0,
          closing_stock: 28,
        },
      ],
      {
        dateRangeLabel: '2026-12-01 to 2026-12-01',
        isOffline: false,
        lastSyncedAt: '2026-12-01T14:00:00.000Z',
      }
    );
    const stkXml = await generateAndParseWorkbook(stockSheets, 'stock.xlsx');
    expect(stkXml['xl/workbook.xml']).toContain('Stock &amp; Inventory');
    expect(stkXml['xl/workbook.xml']).toContain('Stock Summary by Unit');
    const stkAll = Object.values(stkXml).join('\n');
    expect(stkAll).toContain('ICE CREAM SHOP KILIFI');
    expect(stkAll).toContain('STOCK &amp; INVENTORY BALANCE REPORT');
    expect(stkAll).toContain('Scoop');
    expect(stkAll).toContain('Bottle');
    expect(stkAll).toContain('23');
    expect(stkAll).toContain('21');
    expect(stkAll).toContain('29');
    expect(stkAll).toContain('28');
  });

  it('prevents duplicate counting across offline sync/export timing and surfaces INCOMPLETE_HISTORY warnings in Excel', async () => {
    // Shared simulated state for offline queue + server ledger
    let pendingSales: any[] = [
      {
        clientTxId: 'sale-uuid-1',
        receiptNumber: 'KLF-OFF-1',
        terminalId: 'T-1',
        cashierId: 'u-1',
        cashierName: 'Cashier',
        items: [{ productId: 'p-vanilla', productName: 'Vanilla', categoryName: 'Daily', quantity: 3, unitPrice: 150, lineTotal: 450 }],
        subtotal: 450,
        discountAmount: 0,
        taxAmount: 0,
        totalAmount: 450,
        paymentMethod: 'CASH',
        soldAt: '2026-12-02T10:00:00.000Z',
        syncStatus: 'PENDING',
      },
      // Duplicate entry with identical clientTxId -> must be deduplicated
      {
        clientTxId: 'sale-uuid-1',
        receiptNumber: 'KLF-OFF-1',
        terminalId: 'T-1',
        cashierId: 'u-1',
        cashierName: 'Cashier',
        items: [{ productId: 'p-vanilla', productName: 'Vanilla', categoryName: 'Daily', quantity: 3, unitPrice: 150, lineTotal: 450 }],
        subtotal: 450,
        discountAmount: 0,
        taxAmount: 0,
        totalAmount: 450,
        paymentMethod: 'CASH',
        soldAt: '2026-12-02T10:00:00.000Z',
        syncStatus: 'PENDING',
      },
    ];
    let pendingPurchases: any[] = [
      {
        clientPurchaseId: 'pur-uuid-1',
        productId: 'p-vanilla',
        productName: 'Vanilla',
        categoryName: 'Daily',
        supplierId: 'sup-1',
        supplierName: 'Dairy',
        packetsPurchased: 2,
        scoopsPerPacket: 10,
        purchaseUnit: 'Packet',
        subtotal: 2000,
        vatTreatment: 'EXEMPT',
        vatRate: 0,
        vatAmount: 0,
        totalCost: 2000,
        purchaseDate: '2026-12-02',
        actorName: 'Admin',
        createdAt: '2026-12-02T09:00:00.000Z',
        syncStatus: 'PENDING',
      },
    ];

    const cachedSnapshot = [
      {
        product_id: 'p-vanilla',
        product_name: 'Vanilla',
        category_name: 'Daily',
        unit: 'Scoop',
        opening_stock: 10,
        purchased_qty: 0,
        sold_qty: 0,
        adjustments: 0,
        closing_stock: 10,
        low_stock_threshold: 5,
        reconstruction_status: 'COMPLETE',
      },
    ];

    // 1. Offline export with pending sale (-3) and pending purchase (+20) -> 10 + 20 - 3 = 27 (counted once!)
    const offlinePrepared = await prepareStockReportExportData({
      isOnline: false,
      appliedFrom: '2026-12-02',
      appliedTo: '2026-12-02',
      cachedStockRows: cachedSnapshot,
      fetchLiveOverview: async () => {
        throw new Error('offline');
      },
      getPendingSales: async () => pendingSales,
      getPendingPurchases: async () => pendingPurchases,
      lastSyncedAt: '2026-12-02T08:00:00.000Z',
    });
    expect(offlinePrepared.isOffline).toBe(true);
    expect(offlinePrepared.totalPendingApplied).toBe(2);
    expect(offlinePrepared.rows[0].purchased_qty).toBe(20);
    expect(offlinePrepared.rows[0].sold_qty).toBe(3);
    expect(offlinePrepared.rows[0].closing_stock).toBe(27);

    const offlineXml = Object.values(
      await generateAndParseWorkbook(
        buildStockReportSheets(offlinePrepared.rows, {
          dateRangeLabel: offlinePrepared.dateRangeLabel,
          isOffline: offlinePrepared.isOffline,
          lastSyncedAt: offlinePrepared.lastSyncedAt,
          pendingCount: offlinePrepared.totalPendingApplied,
        }),
        'stock-offline.xlsx'
      )
    ).join('\n');
    expect(offlineXml).toContain('OFFLINE DATA (Locally cached + pending)');
    expect(offlineXml).toContain('2 unsynchronised offline transaction(s)');

    // 2. Reconnection + sync + immediate export -> sync clears pending queues, live server returns 27, NO double count!
    let liveServerRows = [
      {
        product_id: 'p-vanilla',
        product_name: 'Vanilla',
        category_name: 'Daily',
        unit: 'Scoop',
        opening_stock: 10,
        purchased_qty: 20,
        sold_qty: 3,
        adjustments: 0,
        closing_stock: 27,
        low_stock_threshold: 5,
        reconstruction_status: 'COMPLETE',
      },
      {
        product_id: 'p-legacy',
        product_name: 'Legacy Sundae',
        category_name: 'Special desserts',
        unit: 'Serving',
        opening_stock: null,
        purchased_qty: 0,
        sold_qty: 2,
        adjustments: 0,
        closing_stock: 4,
        low_stock_threshold: 5,
        reconstruction_status: 'INCOMPLETE_HISTORY',
        reconstruction_note: 'Pre-ledger historical purchases/sales lack movement-level entries.',
      },
    ];

    let capturedQs = '';
    const syncedPrepared = await prepareStockReportExportData({
      isOnline: true,
      appliedFrom: '2026-12-02',
      appliedTo: '2026-12-02',
      cachedStockRows: cachedSnapshot, // Intentionally stale snapshot
      syncPending: async () => {
        pendingSales = [];
        pendingPurchases = [];
      },
      fetchLiveOverview: async (qs) => {
        capturedQs = qs;
        return { stockBalance: liveServerRows };
      },
      getPendingSales: async () => pendingSales,
      getPendingPurchases: async () => pendingPurchases,
      lastSyncedAt: '2026-12-02T08:00:00.000Z',
    });

    expect(capturedQs).toContain('from=');
    expect(capturedQs).toContain('to=');
    expect(syncedPrepared.isOffline).toBe(false);
    expect(syncedPrepared.usedLiveServer).toBe(true);
    expect(syncedPrepared.totalPendingApplied).toBe(0);
    expect(syncedPrepared.rows[0].purchased_qty).toBe(20); // NOT 40
    expect(syncedPrepared.rows[0].sold_qty).toBe(3); // NOT 6
    expect(syncedPrepared.rows[0].closing_stock).toBe(27);

    // 3. Export after report refresh & verify INCOMPLETE_HISTORY warning + UNVERIFIED opening in Excel
    const onlineXml = Object.values(
      await generateAndParseWorkbook(
        buildStockReportSheets(syncedPrepared.rows, {
          dateRangeLabel: syncedPrepared.dateRangeLabel,
          isOffline: syncedPrepared.isOffline,
          lastSyncedAt: syncedPrepared.lastSyncedAt,
          pendingCount: syncedPrepared.totalPendingApplied,
        }),
        'stock-online.xlsx'
      )
    ).join('\n');
    expect(onlineXml).toContain('ONLINE (Live Server)');
    expect(onlineXml).toContain('0 unsynchronised offline transaction(s)');
    expect(onlineXml).toContain('History Integrity Warning');
    expect(onlineXml).toContain('INCOMPLETE_HISTORY');
    expect(onlineXml).toContain('Reconstruction Status');
    expect(onlineXml).toContain('Reconstruction Note');
    expect(onlineXml).toContain('UNVERIFIED');
    expect(onlineXml).toContain('Pre-ledger historical purchases/sales lack movement-level entries.');
  });
});
