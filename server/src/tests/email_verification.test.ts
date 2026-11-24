import crypto from 'node:crypto';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { PglitePoolAdapter } from '../db/pgliteAdapter.js';
import { setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';
import { hashEmailToken, setTestEmailHook } from '../services/emailService.js';

describe('Email Verification & Password Recovery', () => {
  let db: PglitePoolAdapter;
  let app: ReturnType<typeof createApp>;
  let rootAdminToken = '';
  let sentEmails: Array<{ to: string; purpose?: string; rawToken?: string }> = [];

  beforeAll(async () => {
    const pg = new PGlite();
    db = new PglitePoolAdapter(pg);
    setDb(db);
    await seedDatabase(db);
    app = createApp();

    setTestEmailHook(async (mail) => {
      sentEmails.push({
        to: mail.to,
        purpose: mail.meta?.purpose,
        rawToken: mail.meta?.rawToken,
      });
    });

    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ username: env.seedAdminUsername, password: env.seedAdminPassword });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.user.email_verified).toBe(true);
    rootAdminToken = loginRes.body.token;
  }, 30000);

  beforeEach(() => {
    sentEmails = [];
  });

  afterAll(async () => {
    setTestEmailHook(null);
    await db.close();
  });

  it('requires a valid email when creating an ADMIN and preserves existing seeded admin access', async () => {
    const noEmail = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${rootAdminToken}`)
      .send({ username: 'admin_no_email', full_name: 'No Email Admin', password: 'Password123!', role: 'ADMIN' });
    expect(noEmail.status).toBe(400);

    // Seeded admin remains unblocked on protected routes
    const usersRes = await request(app).get('/api/users').set('Authorization', `Bearer ${rootAdminToken}`);
    expect(usersRes.status).toBe(200);
  });

  it('blocks unverified admin from protected routes, stores hashed token, verifies once, and blocks token reuse', async () => {
    const createRes = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${rootAdminToken}`)
      .send({
        username: 'new_admin_1',
        full_name: 'New Admin',
        email: 'newadmin@icecreamshopkilifi.co.ke',
        password: 'Password123!',
        role: 'ADMIN',
      });
    expect(createRes.status).toBe(201);
    expect(createRes.body.user.email_verified).toBe(false);
    expect(sentEmails.length).toBe(1);
    const rawToken = sentEmails[0].rawToken!;
    expect(rawToken).toBeTruthy();

    // Token must be stored hashed in email_tokens (never plaintext)
    const tokRows = await db.query<{ token_hash: string }>(
      'SELECT token_hash FROM email_tokens WHERE user_id = $1',
      [createRes.body.user.id]
    );
    expect(tokRows.rows[0].token_hash).toBe(hashEmailToken(rawToken));
    expect(tokRows.rows[0].token_hash).not.toBe(rawToken);

    // Unverified admin logs in, can reach /me, but is blocked on protected routes
    const unverifiedLogin = await request(app)
      .post('/api/auth/login')
      .send({ username: 'new_admin_1', password: 'Password123!' });
    expect(unverifiedLogin.status).toBe(200);
    const newAdminToken = unverifiedLogin.body.token;

    expect(
      (await request(app).get('/api/auth/me').set('Authorization', `Bearer ${newAdminToken}`)).status
    ).toBe(200);

    const blockedUsers = await request(app)
      .get('/api/users')
      .set('Authorization', `Bearer ${newAdminToken}`);
    expect(blockedUsers.status).toBe(403);
    expect(blockedUsers.body.code).toBe('EMAIL_VERIFICATION_REQUIRED');

    const blockedSettings = await request(app)
      .put('/api/settings')
      .set('Authorization', `Bearer ${newAdminToken}`)
      .send({ tax_config: { rate: 0, inclusive: true, label: 'VAT' } });
    expect(blockedSettings.status).toBe(403);

    // Verify email using rawToken
    const verifyRes = await request(app).post('/api/auth/verify-email').send({ token: rawToken });
    expect(verifyRes.status).toBe(200);

    // Now protected routes work
    const allowedUsers = await request(app)
      .get('/api/users')
      .set('Authorization', `Bearer ${newAdminToken}`);
    expect(allowedUsers.status).toBe(200);

    // Reusing the same verification token must fail
    const reuseRes = await request(app).post('/api/auth/verify-email').send({ token: rawToken });
    expect(reuseRes.status).toBe(400);
  });

  it('rejects expired verification tokens', async () => {
    const createRes = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${rootAdminToken}`)
      .send({
        username: 'exp_admin',
        full_name: 'Expired Admin',
        email: 'expadmin@icecreamshopkilifi.co.ke',
        password: 'Password123!',
        role: 'ADMIN',
      });
    expect(createRes.status).toBe(201);
    const rawToken = sentEmails[0].rawToken!;

    // Backdate token expiry
    await db.query(
      `UPDATE email_tokens SET expires_at = NOW() - INTERVAL '1 hour' WHERE user_id = $1`,
      [createRes.body.user.id]
    );

    const res = await request(app).post('/api/auth/verify-email').send({ token: rawToken });
    expect(res.status).toBe(400);
  });

  it('supports resend verification without email enumeration and enforces resend rate limiting', async () => {
    // Unknown email returns generic 200 and sends no email
    const unknownRes = await request(app)
      .post('/api/auth/resend-verification')
      .send({ email: 'doesnotexist@example.com' });
    expect(unknownRes.status).toBe(200);
    expect(sentEmails.length).toBe(0);

    // Resend for unverified expadmin@icecreamshopkilifi.co.ke (limit 5 per 15m)
    for (let i = 0; i < 5; i++) {
      const r = await request(app)
        .post('/api/auth/resend-verification')
        .send({ email: 'expadmin@icecreamshopkilifi.co.ke' });
      expect(r.status).toBe(200);
    }
    expect(sentEmails.length).toBe(5);

    const rateLimited = await request(app)
      .post('/api/auth/resend-verification')
      .send({ email: 'expadmin@icecreamshopkilifi.co.ke' });
    expect(rateLimited.status).toBe(429);

    // Latest token works
    const latestToken = sentEmails[sentEmails.length - 1].rawToken!;
    const verifyRes = await request(app).post('/api/auth/verify-email').send({ token: latestToken });
    expect(verifyRes.status).toBe(200);
  });

  it('provides password recovery only for verified emails without enumeration and prevents reset token reuse', async () => {
    // Create unverified cashier -> forgot-password must NOT send a reset token
    await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${rootAdminToken}`)
      .send({
        username: 'unverified_cashier',
        full_name: 'Unverified Cashier',
        email: 'unverified@icecreamshopkilifi.co.ke',
        password: 'Password123!',
        role: 'CASHIER',
      });
    sentEmails = [];

    const unverifiedForgot = await request(app)
      .post('/api/auth/forgot-password')
      .send({ email: 'unverified@icecreamshopkilifi.co.ke' });
    expect(unverifiedForgot.status).toBe(200);
    expect(sentEmails.length).toBe(0);

    // Verified admin (newadmin@icecreamshopkilifi.co.ke) can request password reset
    const forgotRes = await request(app)
      .post('/api/auth/forgot-password')
      .send({ email: 'newadmin@icecreamshopkilifi.co.ke' });
    expect(forgotRes.status).toBe(200);
    expect(sentEmails.length).toBe(1);
    expect(sentEmails[0].purpose).toBe('PASSWORD_RESET');

    const resetToken = sentEmails[0].rawToken!;
    const resetRes = await request(app)
      .post('/api/auth/reset-password')
      .send({ token: resetToken, newPassword: 'NewStrongPassword@2026' });
    expect(resetRes.status).toBe(200);

    // Old password fails, new password succeeds
    const oldLogin = await request(app)
      .post('/api/auth/login')
      .send({ username: 'new_admin_1', password: 'Password123!' });
    expect(oldLogin.status).toBe(401);

    const newLogin = await request(app)
      .post('/api/auth/login')
      .send({ username: 'new_admin_1', password: 'NewStrongPassword@2026' });
    expect(newLogin.status).toBe(200);

    // Reusing reset token fails
    const reuseReset = await request(app)
      .post('/api/auth/reset-password')
      .send({ token: resetToken, newPassword: 'AnotherPassword@2026' });
    expect(reuseReset.status).toBe(400);

    // Random unknown token fails
    const badReset = await request(app)
      .post('/api/auth/reset-password')
      .send({ token: crypto.randomBytes(24).toString('base64url'), newPassword: 'AnotherPassword@2026' });
    expect(badReset.status).toBe(400);
  });
});
