import dotenv from 'dotenv';

dotenv.config();

export const env = {
  port: Number(process.env.PORT || 4000),
  nodeEnv: process.env.NODE_ENV || 'development',
  databaseUrl: process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/kilifi_pos',
  jwtSecret: process.env.JWT_SECRET || 'kilifi-dev-secret-change-in-production-2026',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '12h',
  corsOrigin: process.env.CORS_ORIGIN || 'http://localhost:5173',
  seedAdminUsername: process.env.SEED_ADMIN_USERNAME || 'admin',
  seedAdminPassword: process.env.SEED_ADMIN_PASSWORD || 'KilifiAdmin@2026!',
  seedAdminName: process.env.SEED_ADMIN_NAME || 'Kilifi Administrator',
  daraja: {
    env: process.env.DARAJA_ENV || 'sandbox',
    consumerKey: process.env.DARAJA_CONSUMER_KEY || '',
    consumerSecret: process.env.DARAJA_CONSUMER_SECRET || '',
    shortcode: process.env.DARAJA_SHORTCODE || '',
    paybillNumber: process.env.DARAJA_PAYBILL_NUMBER || process.env.DARAJA_SHORTCODE || '',
    passkey: process.env.DARAJA_PASSKEY || '',
    callbackUrl: process.env.DARAJA_CALLBACK_URL || '',
    c2bConfirmationUrl: process.env.DARAJA_C2B_CONFIRMATION_URL || '',
    c2bValidationUrl: process.env.DARAJA_C2B_VALIDATION_URL || '',
    webhookToken: process.env.DARAJA_WEBHOOK_TOKEN || '',
    sendMoneyPhone: process.env.MPESA_SEND_MONEY_PHONE || '',
    sendMoneyName: process.env.MPESA_SEND_MONEY_NAME || 'Ice Cream Shop Kilifi',
  },
  card: {
    providerName: process.env.CARD_PROVIDER_NAME || 'pesapal',
    apiKey: process.env.CARD_PROVIDER_API_KEY || '',
    apiSecret: process.env.CARD_PROVIDER_API_SECRET || '',
    webhookSecret: process.env.CARD_PROVIDER_WEBHOOK_SECRET || '',
  },
};
