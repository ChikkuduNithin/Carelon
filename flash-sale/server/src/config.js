// All settings come from environment variables (or .env), with safe LOCAL defaults.
require('dotenv').config({ quiet: true });

const DEV_ADMIN_KEY = 'dev-admin-key';
const DEV_WEBHOOK_SECRET = 'dev-payment-secret';
const MIN_SECRET_LENGTH = 16;

/**
 * Builds the settings from an environment. Exported so the rules can be tested
 * without touching process.env.
 *
 * Production is strict. A server started with NODE_ENV=production REFUSES to
 * boot unless both secrets are set to real values, instead of silently running
 * with the public development defaults (anyone could then call the admin API or
 * forge a payment confirmation).
 */
function buildConfig(env) {
  const production = env.NODE_ENV === 'production';
  const adminKey = env.ADMIN_KEY || DEV_ADMIN_KEY;
  const paymentWebhookSecret = env.PAYMENT_WEBHOOK_SECRET || DEV_WEBHOOK_SECRET;

  if (production) {
    const problems = [];
    for (const [name, value, devDefault] of [
      ['ADMIN_KEY', adminKey, DEV_ADMIN_KEY],
      ['PAYMENT_WEBHOOK_SECRET', paymentWebhookSecret, DEV_WEBHOOK_SECRET],
    ]) {
      if (value === devDefault) problems.push(`${name} is unset (the public development default is not allowed)`);
      else if (value.length < MIN_SECRET_LENGTH) problems.push(`${name} must be at least ${MIN_SECRET_LENGTH} characters`);
    }
    if (problems.length) throw new Error(`Refusing to start in production: ${problems.join('; ')}`);
  }

  return {
    port: Number(env.PORT || 4000),
    mongoUri: env.MONGO_URI || 'mongodb://127.0.0.1:27017',
    mongoDb: env.MONGO_DB || 'flashsale',
    redisUrl: env.REDIS_URL || 'redis://127.0.0.1:6379/0',
    // Demo helpers for the React client (/api/dev: reset the sale, "pay" without a
    // gateway). They are UNAUTHENTICATED and can wipe a live sale, so they are
    // OPT-IN (ENABLE_DEV_ROUTES=1) and can never be switched on in production.
    enableDevRoutes: !production && env.ENABLE_DEV_ROUTES === '1',
    adminKey,
    sweepIntervalMs: Number(env.SWEEP_INTERVAL_MS || 1000), // expiry sweeper period
    reconcileIntervalMs: Number(env.RECONCILE_INTERVAL_MS || 60_000), // Redis<->MongoDB repair period
    reserveRateLimitPerSec: Number(env.RESERVE_RATE_LIMIT || 5), // per customer
    statusRateLimitPerSec: Number(env.STATUS_RATE_LIMIT || 10), // per customer (polling)
    paymentWebhookSecret,
  };
}

const config = buildConfig(process.env);
// Not enumerable: `{ ...config }` in tests and callers still copies only settings.
Object.defineProperty(config, 'buildConfig', { value: buildConfig });

module.exports = config;
