// All settings come from environment variables (or .env), with safe local defaults.
require('dotenv').config({ quiet: true });

const config = {
  port: Number(process.env.PORT || 4000),
  mongoUri: process.env.MONGO_URI || 'mongodb://127.0.0.1:27017',
  mongoDb: process.env.MONGO_DB || 'flashsale',
  redisUrl: process.env.REDIS_URL || 'redis://127.0.0.1:6379/0',
  adminKey: process.env.ADMIN_KEY || 'dev-admin-key',
  sweepIntervalMs: Number(process.env.SWEEP_INTERVAL_MS || 1000), // expiry sweeper period
  paymentWebhookSecret: process.env.PAYMENT_WEBHOOK_SECRET || 'dev-payment-secret',
};

module.exports = config;
