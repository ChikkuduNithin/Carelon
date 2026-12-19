/**
 * Creates the Diwali sale from the use case.
 *
 *   npm run seed                          -> starts 60 s from now, lasts 2 hours
 *   npm run seed -- --start-in 10         -> starts 10 s from now
 *   npm run seed -- --start 2026-12-20T12:00:00+05:30
 *   npm run seed -- --reset               -> delete the existing sale first (all its data)
 *   options: --stock 10  --ttl 600  --duration-min 120  --waitlist 1000  --sale-id diwali-2026-phone
 */
const { parseArgs } = require('node:util');
const config = require('../src/config');
const { connectRedis } = require('../src/db/redis');
const { connectMongo } = require('../src/db/mongo');
const { ensureIndexes } = require('../src/db/indexes');
const { createSaleService, createSaleSchema } = require('../src/services/saleService');
const { saleKeys } = require('../src/redis/keys');

const { values: args } = parseArgs({
  options: {
    'sale-id': { type: 'string', default: 'diwali-2026-phone' },
    start: { type: 'string' },
    'start-in': { type: 'string', default: '60' },
    'duration-min': { type: 'string', default: '120' },
    stock: { type: 'string', default: '10' },
    ttl: { type: 'string', default: '600' },
    waitlist: { type: 'string', default: '1000' },
    reset: { type: 'boolean', default: false },
  },
});

async function main() {
  const redis = await connectRedis(config.redisUrl);
  const { client, db } = await connectMongo(config.mongoUri, config.mongoDb);
  try {
    await ensureIndexes(db);
    const saleId = args['sale-id'];

    if (args.reset) {
      const k = saleKeys(saleId);
      await redis.del(...Object.values(k));
      await Promise.all([
        db.collection('sales').deleteOne({ _id: saleId }),
        db.collection('reservations').deleteMany({ saleId }),
        db.collection('orders').deleteMany({ saleId }),
      ]);
      console.log(`Reset sale "${saleId}"`);
    }

    const startAt = args.start ? new Date(args.start) : new Date(Date.now() + Number(args['start-in']) * 1000);
    const endAt = new Date(startAt.getTime() + Number(args['duration-min']) * 60 * 1000);

    const input = createSaleSchema.parse({
      saleId,
      productName: 'Mobile Phone',
      sku: 'PHONE-001',
      originalPrice: 2_000_000, // ₹20,000 in paise
      discountPct: 50, //          -> sale price ₹10,000
      totalStock: Number(args.stock),
      startAt: startAt.toISOString(),
      endAt: endAt.toISOString(),
      holdTtlSec: Number(args.ttl),
      maxWaitlist: Number(args.waitlist),
    });

    const sale = await createSaleService({ db, redis }).createSale(input);
    console.log(JSON.stringify(sale, null, 2));
  } finally {
    await redis.quit();
    await client.close();
  }
}

main().catch((err) => {
  console.error(`Seed failed: ${err.code || ''} ${err.message}`);
  process.exit(1);
});
