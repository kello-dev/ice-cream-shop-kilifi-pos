import { describe, expect, it } from 'vitest';
import { buildEnv } from '../config/env.js';

describe('Environment Configuration Validation', () => {
  const validJwt = 'a'.repeat(64);
  const validPass = 'StrongAdminPass!2026';

  it('allows development defaults when NODE_ENV is not production', () => {
    const cfg = buildEnv({ NODE_ENV: 'development' });
    expect(cfg.nodeEnv).toBe('development');
    expect(cfg.jwtSecret).toBeTruthy();
    expect(cfg.seedAdminPassword).toBeTruthy();
  });

  it('refuses production startup when JWT_SECRET is missing, empty, or shorter than 64 chars', () => {
    expect(() =>
      buildEnv({ NODE_ENV: 'production', SEED_ADMIN_PASSWORD: validPass })
    ).toThrow(/JWT_SECRET/);

    expect(() =>
      buildEnv({ NODE_ENV: 'production', JWT_SECRET: '   ', SEED_ADMIN_PASSWORD: validPass })
    ).toThrow(/JWT_SECRET/);

    const shortSecret = 'short-secret-value';
    expect(() =>
      buildEnv({ NODE_ENV: 'production', JWT_SECRET: shortSecret, SEED_ADMIN_PASSWORD: validPass })
    ).toThrow(/JWT_SECRET/);
    try {
      buildEnv({ NODE_ENV: 'production', JWT_SECRET: shortSecret, SEED_ADMIN_PASSWORD: validPass });
    } catch (err: any) {
      expect(err.message).not.toContain(shortSecret);
    }
  });

  it('refuses production startup when SEED_ADMIN_PASSWORD is missing, empty, or shorter than 16 chars', () => {
    expect(() =>
      buildEnv({ NODE_ENV: 'production', JWT_SECRET: validJwt })
    ).toThrow(/SEED_ADMIN_PASSWORD/);

    expect(() =>
      buildEnv({ NODE_ENV: 'production', JWT_SECRET: validJwt, SEED_ADMIN_PASSWORD: '' })
    ).toThrow(/SEED_ADMIN_PASSWORD/);

    const weakPass = 'WeakPass123!';
    expect(() =>
      buildEnv({ NODE_ENV: 'production', JWT_SECRET: validJwt, SEED_ADMIN_PASSWORD: weakPass })
    ).toThrow(/SEED_ADMIN_PASSWORD/);
    try {
      buildEnv({ NODE_ENV: 'production', JWT_SECRET: validJwt, SEED_ADMIN_PASSWORD: weakPass });
    } catch (err: any) {
      expect(err.message).not.toContain(weakPass);
    }
  });

  it('succeeds in production when JWT_SECRET >= 64 chars and SEED_ADMIN_PASSWORD >= 16 chars', () => {
    const cfg = buildEnv({
      NODE_ENV: 'production',
      JWT_SECRET: validJwt,
      SEED_ADMIN_PASSWORD: validPass,
    });
    expect(cfg.nodeEnv).toBe('production');
    expect(cfg.jwtSecret).toBe(validJwt);
    expect(cfg.seedAdminPassword).toBe(validPass);
  });
});
