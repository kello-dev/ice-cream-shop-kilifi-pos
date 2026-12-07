import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { setDb } from '../db/pool.js';
import { runMigrations } from '../db/migrate.js';
import { seedDatabase } from '../db/seed.js';
import { createEmbeddedSqlitePool } from '../db/sqliteAdapter.js';
import { restoreVerifiedBackupFromFile } from '../routes/dataManagement.js';

describe('Self-Contained Versioned Backup & Restoration Hardening', () => {
  const dirsToClean: string[] = [];

  afterEach(() => {
    delete process.env.BACKUP_DIR;
    for (const d of dirsToClean.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('exports self-contained v2 backup and restores into a completely empty SQLite database with full FK & row-count integrity', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-bk-v2-'));
    dirsToClean.push(tmpDir);
    const srcDbPath = path.join(tmpDir, 'source.sqlite');
    const dstDbPath = path.join(tmpDir, 'empty-target.sqlite');
    const backupDir = path.join(tmpDir, 'backups');
    process.env.BACKUP_DIR = backupDir;
    process.env.HYBRID_LOCAL_MODE = 'false';

    // 1. Populate source SQLite DB via real API routes
    const srcDb = await createEmbeddedSqlitePool(srcDbPath);
    let backupFile = '';
    let parsedBackup: any;
    try {
      setDb(srcDb);
      await seedDatabase(srcDb);
      const app = createApp();

      const loginRes = await request(app).post('/api/auth/login').send({
        username: 'admin',
        password: env.seedAdminPassword,
      });
      expect(loginRes.status).toBe(200);
      const authHeader = { Authorization: `Bearer ${loginRes.body.token}` };

      const catRes = await request(app).get('/api/catalog').set(authHeader);
      const cat = catRes.body.categories.find((c: any) => !c.requires_flavour) || catRes.body.categories[0];
      const catId = cat.id;

      const prodRes = await request(app).post('/api/catalog/products').set(authHeader).send({
        category_id: catId,
        name: 'Backup Test Gelato',
        base_price: 300,
        stock_units: 25,
        low_stock_threshold: 5,
        is_active: true,
      });
      expect(prodRes.status).toBe(201);
      const productId = prodRes.body.product.id;

      const shiftRes = await request(app).post('/api/shifts/open').set(authHeader).send({
        terminalId: 'BK-TERM-01',
        openingFloat: 1000,
      });
      expect(shiftRes.status).toBe(201);

      const saleRes = await request(app).post('/api/sales').set(authHeader).send({
        clientTxId: uuidv4(),
        terminalId: 'BK-TERM-01',
        shiftId: shiftRes.body.shift.id,
        items: [{ productId, quantity: 3 }],
        paymentMethod: 'CASH',
        amountTendered: 1000,
      });
      expect(saleRes.status).toBe(201);

      const backupRes = await request(app).post('/api/data-management/backups/create').set(authHeader).send({});
      expect(backupRes.status).toBe(200);
      backupFile = path.join(backupDir, backupRes.body.backupFile);

      parsedBackup = JSON.parse(fs.readFileSync(backupFile, 'utf8'));
      expect(parsedBackup.version).toBe(2);
      expect(parsedBackup.tables.users.length).toBeGreaterThanOrEqual(1);
      expect(parsedBackup.tables.products.length).toBeGreaterThanOrEqual(1);
      expect(parsedBackup.tables.sales.length).toBe(1);
      expect(parsedBackup.tables.sale_items.length).toBe(1);
      expect(parsedBackup.tables.payments.length).toBe(1);
      expect(parsedBackup.tables.shifts.length).toBe(1);
    } finally {
      await srcDb.close();
    }

    // 2. Restore into a completely empty SQLite database (schema only, 0 rows)
    const dstDb = await createEmbeddedSqlitePool(dstDbPath);
    try {
      await runMigrations(dstDb);
      const beforeUsers = await dstDb.query<{ count: number }>('SELECT COUNT(*) AS count FROM users');
      expect(Number(beforeUsers.rows[0].count)).toBe(0);

      const restoreRes = await restoreVerifiedBackupFromFile(dstDb, backupFile);
      expect(restoreRes.version).toBe(2);

      // Duplicate restoration must be idempotent without errors
      const dupRestoreRes = await restoreVerifiedBackupFromFile(dstDb, backupFile);
      expect(dupRestoreRes.sha256).toBe(restoreRes.sha256);

      const [uCount, pCount, sCount, siCount, payCount, shCount, fkCheck] = await Promise.all([
        dstDb.query<{ count: number }>('SELECT COUNT(*) AS count FROM users'),
        dstDb.query<{ count: number }>('SELECT COUNT(*) AS count FROM products'),
        dstDb.query<{ count: number }>('SELECT COUNT(*) AS count FROM sales'),
        dstDb.query<{ count: number }>('SELECT COUNT(*) AS count FROM sale_items'),
        dstDb.query<{ count: number }>('SELECT COUNT(*) AS count FROM payments'),
        dstDb.query<{ count: number }>('SELECT COUNT(*) AS count FROM shifts'),
        dstDb.query('PRAGMA foreign_key_check'),
      ]);

      expect(Number(uCount.rows[0].count)).toBe(parsedBackup.tables.users.length);
      expect(Number(pCount.rows[0].count)).toBe(parsedBackup.tables.products.length);
      expect(Number(sCount.rows[0].count)).toBe(1);
      expect(Number(siCount.rows[0].count)).toBe(1);
      expect(Number(payCount.rows[0].count)).toBe(1);
      expect(Number(shCount.rows[0].count)).toBe(1);
      expect(fkCheck.rows.length).toBe(0);
    } finally {
      await dstDb.close();
    }
  });

  it('rejects incomplete v1 backups missing parent records, corrupted SHA-256 backups, and rolls back atomically on failure', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-bk-guard-'));
    dirsToClean.push(tmpDir);
    const dbPath = path.join(tmpDir, 'empty.sqlite');
    const db = await createEmbeddedSqlitePool(dbPath);
    await runMigrations(db);

    try {
      // 1. Incomplete v1 backup (has sales without users/products)
      const incompletePath = path.join(tmpDir, 'incomplete-v1.json');
      const incompleteRaw = JSON.stringify({
        version: 1,
        tables: {
          sales: [{ id: uuidv4(), client_tx_id: uuidv4(), receipt_number: 'R-1', terminal_id: 'T1', cashier_id: uuidv4(), subtotal: 100, total_amount: 100, status: 'COMPLETED' }],
        },
      });
      fs.writeFileSync(incompletePath, incompleteRaw);
      fs.writeFileSync(`${incompletePath}.sha256`, crypto.createHash('sha256').update(incompleteRaw).digest('hex'));

      await expect(restoreVerifiedBackupFromFile(db, incompletePath)).rejects.toThrow(
        /missing required parent records/i
      );

      // 2. Corrupted SHA-256 backup
      const corruptPath = path.join(tmpDir, 'corrupt.json');
      fs.writeFileSync(corruptPath, JSON.stringify({ version: 2, tables: { users: [] } }));
      fs.writeFileSync(`${corruptPath}.sha256`, '0'.repeat(64));

      await expect(restoreVerifiedBackupFromFile(db, corruptPath)).rejects.toThrow(/SHA-256 mismatch/i);

      // 3. Atomic rollback on mid-transaction error (invalid column on child row after valid parent row)
      const rollbackPath = path.join(tmpDir, 'rollback.json');
      const rollbackRaw = JSON.stringify({
        version: 2,
        tables: {
          users: [
            {
              id: uuidv4(),
              username: 'temp_user',
              full_name: 'Temp User',
              password_hash: 'hash',
              role: 'ADMIN',
              is_active: true,
              email_verified: true,
              token_version: 1,
            },
          ],
          sales: [{ id: uuidv4(), nonexistent_column: 'boom' }],
        },
      });
      fs.writeFileSync(rollbackPath, rollbackRaw);
      fs.writeFileSync(`${rollbackPath}.sha256`, crypto.createHash('sha256').update(rollbackRaw).digest('hex'));

      await expect(restoreVerifiedBackupFromFile(db, rollbackPath)).rejects.toThrow(/Invalid column/i);
      const userCountAfterRollback = await db.query<{ count: number }>('SELECT COUNT(*) AS count FROM users');
      expect(Number(userCountAfterRollback.rows[0].count)).toBe(0);
    } finally {
      await db.close();
    }
  });
});
