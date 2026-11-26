import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { createApp } from '../app.js';
import { PglitePoolAdapter } from '../db/pgliteAdapter.js';
import { setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';
import { setTestEmailHook } from '../services/emailService.js';
import { env } from '../config/env.js';

describe('Production Account Management Policy', () => {
  let db: PglitePoolAdapter;
  let app: ReturnType<typeof createApp>;
  const sentEmails: Array<{ to: string; subject: string; text: string; rawToken?: string }> = [];

  beforeAll(async () => {
    const pg = new PGlite();
    db = new PglitePoolAdapter(pg);
    setDb(db);
    await seedDatabase(db);
    app = createApp();

    setTestEmailHook(async (mail) => {
      sentEmails.push({
        to: mail.to,
        subject: mail.subject,
        text: mail.text,
        rawToken: mail.meta?.rawToken,
      });
    });
  }, 60000);

  afterAll(async () => {
    setTestEmailHook(null);
    await db.close();
  });

  it('allows Admin without email to access POS, then register & verify Gmail via one-time token', async () => {
    // Clear seeded admin email to simulate an owner account without email configured yet
    await db.query(`UPDATE users SET email = NULL, email_verified = FALSE WHERE username = 'admin'`);

    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ username: env.seedAdminUsername, password: env.seedAdminPassword });
    expect(loginRes.status).toBe(200);
    const adminToken = loginRes.body.token;

    // Owner without email configured can still access protected routes
    const catalogRes = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(catalogRes.status).toBe(200);

    // One-time Gmail registration
    sentEmails.length = 0;
    const regRes = await request(app)
      .post('/api/auth/register-email')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ email: 'kilifi.owner@gmail.com' });
    expect(regRes.status).toBe(200);
    expect(regRes.body.delivered).toBe(true);
    expect(sentEmails.length).toBe(1);
    const rawToken = sentEmails[0].rawToken!;
    expect(rawToken).toBeTruthy();

    // Verify one-time token
    const verifyRes = await request(app)
      .post('/api/auth/verify-email')
      .send({ token: rawToken });
    expect(verifyRes.status).toBe(200);

    // Token cannot be reused
    const reuseRes = await request(app)
      .post('/api/auth/verify-email')
      .send({ token: rawToken });
    expect(reuseRes.status).toBe(400);

    const meRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.user.email).toBe('kilifi.owner@gmail.com');
    expect(meRes.body.user.email_verified).toBe(true);
  });

  it('enforces unique emails, supports admin password change with confirmation, invalidates sessions, and notifies verified user', async () => {
    const adminLogin = await request(app)
      .post('/api/auth/login')
      .send({ username: env.seedAdminUsername, password: env.seedAdminPassword });
    const adminToken = adminLogin.body.token;

    // Duplicate email rejected (409)
    const dupRes = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'cashier_dup',
        full_name: 'Dup Cashier',
        email: 'kilifi.owner@gmail.com',
        password: 'CashierPass@2026!',
        role: 'CASHIER',
      });
    expect(dupRes.status).toBe(409);

    // Create cashier with unique email and verify it
    sentEmails.length = 0;
    const createRes = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'cashier_policy',
        full_name: 'Policy Cashier',
        email: 'cashier.policy@gmail.com',
        password: 'OldPassword@2026!',
        role: 'CASHIER',
      });
    expect(createRes.status).toBe(201);
    expect(createRes.body.user.password_hash).toBeUndefined();
    const cashierId = createRes.body.user.id;
    const verifyTok = sentEmails[0].rawToken!;
    await request(app).post('/api/auth/verify-email').send({ token: verifyTok });

    // Cashier logs in -> receives active JWT
    const cashierLogin = await request(app)
      .post('/api/auth/login')
      .send({ username: 'cashier_policy', password: 'OldPassword@2026!' });
    expect(cashierLogin.status).toBe(200);
    const oldCashierToken = cashierLogin.body.token;

    const beforeChangeMe = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${oldCashierToken}`);
    expect(beforeChangeMe.status).toBe(200);

    // Admin changes cashier password without knowing existing password (requires confirm: true)
    const missingConfirm = await request(app)
      .post(`/api/users/${cashierId}/change-password`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ newPassword: 'NewPassword@2026!' });
    expect(missingConfirm.status).toBe(400);

    sentEmails.length = 0;
    const changeRes = await request(app)
      .post(`/api/users/${cashierId}/change-password`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ newPassword: 'NewPassword@2026!', confirm: true });
    expect(changeRes.status).toBe(200);
    expect(changeRes.body.notified).toBe(true);
    expect(sentEmails.some((e) => e.to === 'cashier.policy@gmail.com' && e.subject.includes('Password Changed'))).toBe(true);

    // Old active JWT session is immediately invalidated
    const invalidatedMe = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${oldCashierToken}`);
    expect(invalidatedMe.status).toBe(401);

    // New login with new password works
    const newLogin = await request(app)
      .post('/api/auth/login')
      .send({ username: 'cashier_policy', password: 'NewPassword@2026!' });
    expect(newLogin.status).toBe(200);

    // Audit log recorded without exposing password
    const auditRes = await db.query(
      `SELECT action, details FROM audit_logs WHERE entity_id = $1 AND action = 'ADMIN_PASSWORD_CHANGED'`,
      [cashierId]
    );
    expect(auditRes.rows.length).toBe(1);
    expect(JSON.stringify(auditRes.rows[0])).not.toContain('NewPassword@2026!');
  });
});
