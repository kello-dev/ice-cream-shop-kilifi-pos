import dotenv from 'dotenv';

dotenv.config();

export function buildEnv(source: NodeJS.ProcessEnv = process.env) {
  const nodeEnv = source.NODE_ENV || 'development';
  const isProd = nodeEnv === 'production';
  const hybridLocalMode = source.HYBRID_LOCAL_MODE === 'true';

  const rawJwtSecret = source.JWT_SECRET?.trim() || '';
  const rawAdminPassword = source.SEED_ADMIN_PASSWORD?.trim() || '';

  if (isProd) {
    if (!rawJwtSecret || rawJwtSecret.length < 64) {
      throw new Error(
        'Production configuration error: JWT_SECRET must be set and at least 64 characters long.'
      );
    }
    if (!hybridLocalMode && (!rawAdminPassword || rawAdminPassword.length < 16)) {
      throw new Error(
        'Production configuration error: SEED_ADMIN_PASSWORD must be set and at least 16 characters long.'
      );
    }
    if (!hybridLocalMode && source.CORS_ORIGIN?.trim() === '*') {
      throw new Error('Production configuration error: wildcard CORS_ORIGIN=* is not permitted.');
    }
    const rawRecoveryKey = source.ACTIVATION_RECOVERY_KEY?.trim() || '';
    if (rawRecoveryKey && !/^[0-9a-fA-F]{64}$/.test(rawRecoveryKey) && Buffer.from(rawRecoveryKey, 'base64').length !== 32) {
      throw new Error('Production configuration error: ACTIVATION_RECOVERY_KEY must be a 32-byte key.');
    }
  }

  return {
    port: Number(source.PORT ?? 4000),
    host: source.HOST?.trim() || (hybridLocalMode ? '127.0.0.1' : '0.0.0.0'),
    nodeEnv,
    hybridLocalMode,
    deviceId: source.DEVICE_ID?.trim() || '',
    remoteServerUrl: source.REMOTE_SERVER_URL?.trim() || '',
    activationRecoveryKey: source.ACTIVATION_RECOVERY_KEY?.trim() || '',
    appVersion: source.APP_VERSION?.trim() || '1.0.0',
    pgliteDataDir: source.PGLITE_DATA_DIR?.trim() || './.pglite-data',
    sqliteDbPath: source.SQLITE_DB_PATH?.trim() || './.sqlite-data/kilifi-pos.sqlite',
    useEmbeddedSqlite:
      source.USE_EMBEDDED_SQLITE === 'true' ||
      (hybridLocalMode && source.USE_EMBEDDED_PG !== 'true' && source.USE_EMBEDDED_SQLITE !== 'false'),
    backupDir: source.BACKUP_DIR?.trim() || '',
    clientDistDir: source.CLIENT_DIST_DIR?.trim() || '',
    databaseUrl: source.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/kilifi_pos',
    jwtSecret: rawJwtSecret || 'kilifi-dev-secret-change-in-production-2026',
    jwtExpiresIn: source.JWT_EXPIRES_IN || '12h',
    corsOrigin: source.CORS_ORIGIN || 'http://localhost:5173',
    seedAdminUsername: source.SEED_ADMIN_USERNAME || 'admin',
    seedAdminPassword: rawAdminPassword || 'KilifiAdmin@2026!',
    seedAdminName: source.SEED_ADMIN_NAME || 'Kilifi Administrator',
    daraja: {
      env: source.DARAJA_ENV || 'sandbox',
      consumerKey: source.DARAJA_CONSUMER_KEY || '',
      consumerSecret: source.DARAJA_CONSUMER_SECRET || '',
      shortcode: source.DARAJA_SHORTCODE || '',
      paybillNumber: source.DARAJA_PAYBILL_NUMBER || source.DARAJA_SHORTCODE || '',
      passkey: source.DARAJA_PASSKEY || '',
      callbackUrl: source.DARAJA_CALLBACK_URL || '',
      c2bConfirmationUrl: source.DARAJA_C2B_CONFIRMATION_URL || '',
      c2bValidationUrl: source.DARAJA_C2B_VALIDATION_URL || '',
      webhookToken: source.DARAJA_WEBHOOK_TOKEN || '',
      sendMoneyPhone: source.MPESA_SEND_MONEY_PHONE || '',
      sendMoneyName: source.MPESA_SEND_MONEY_NAME || 'Ice Cream Shop Kilifi',
    },
    paystack: {
      secretKey: source.PAYSTACK_SECRET_KEY?.trim() || '',
      publicKey: source.PAYSTACK_PUBLIC_KEY?.trim() || '',
      defaultCustomerEmail:
        source.PAYSTACK_DEFAULT_EMAIL?.trim() || 'pos-customer@icecreamshopkilifi.co.ke',
    },
    card: {
      providerName: source.CARD_PROVIDER_NAME || 'pesapal',
      apiKey: source.CARD_PROVIDER_API_KEY || '',
      apiSecret: source.CARD_PROVIDER_API_SECRET || '',
      webhookSecret: source.CARD_PROVIDER_WEBHOOK_SECRET || '',
    },
    email: {
      provider: source.EMAIL_PROVIDER || (source.RESEND_API_KEY ? 'resend' : 'disabled'),
      from: source.EMAIL_FROM || 'noreply@icecreamshopkilifi.co.ke',
      appBaseUrl: source.APP_BASE_URL || 'http://localhost:5173',
      resendApiKey: source.RESEND_API_KEY || '',
      smtpHost: source.SMTP_HOST || '',
      smtpPort: Number(source.SMTP_PORT || 587),
      smtpUser: source.SMTP_USER || '',
      smtpPass: source.SMTP_PASS || '',
    },
  };
}

export const env = buildEnv();
