const config = require('../../src/config');
const { connectRedis } = require('../../src/db/redis');
const { connectMongo } = require('../../src/db/mongo');
const { ensureIndexes } = require('../../src/db/indexes');
const { createApp } = require('../../src/app');

/**
 * Shared test setup: real Redis (DB 1) + real MongoDB (flashsale_test).
 * reset() wipes both before each test, but refuses to run against anything
 * that does not look like a test database.
 */
async function createTestContext() {
  if (!config.mongoDb.endsWith('_test') || !/\/1$/.test(config.redisUrl)) {
    throw new Error(`Refusing to run tests against non-test stores: ${config.mongoDb} ${config.redisUrl}`);
  }
  const redis = await connectRedis(config.redisUrl);
  const mongo = await connectMongo(config.mongoUri, config.mongoDb);
  const app = createApp({ redis, db: mongo.db });

  return {
    redis,
    db: mongo.db,
    app,
    services: app.locals.services,
    adminKey: config.adminKey,
    async reset() {
      await redis.flushdb();
      await mongo.db.dropDatabase();
      await ensureIndexes(mongo.db);
    },
    async close() {
      await redis.quit();
      await mongo.client.close();
    },
  };
}

/** A valid sale body. Override any field; time offsets are relative to now. */
function saleBody({ startInSec = -1, durationSec = 3600, ...overrides } = {}) {
  const startAt = new Date(Date.now() + startInSec * 1000);
  const endAt = new Date(startAt.getTime() + durationSec * 1000);
  return {
    saleId: 'diwali-test',
    productName: 'Mobile Phone',
    sku: 'PHONE-001',
    originalPrice: 2_000_000,
    discountPct: 50,
    totalStock: 10,
    startAt: startAt.toISOString(),
    endAt: endAt.toISOString(),
    ...overrides,
  };
}

module.exports = { createTestContext, saleBody };
