const request = require('supertest');
const { createTestContext, saleBody } = require('./helpers/testContext');
const { saleKeys } = require('../src/redis/keys');
const { computeStatus } = require('../src/services/saleService');

let ctx;
beforeAll(async () => {
  ctx = await createTestContext();
});
beforeEach(() => ctx.reset());
afterAll(() => ctx.close());

const createSale = (body = saleBody(), key = ctx.adminKey) =>
  request(ctx.app).post('/api/admin/sales').set('X-Admin-Key', key).send(body);

describe('POST /api/admin/sales (schedule a sale)', () => {
  test('401 without the admin key', async () => {
    const res = await request(ctx.app).post('/api/admin/sales').send(saleBody());
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });

  test('401 with a wrong admin key', async () => {
    const res = await createSale(saleBody(), 'wrong-key');
    expect(res.status).toBe(401);
  });

  test('400 with the list of problems for an invalid body', async () => {
    const res = await createSale({ saleId: 'X!', totalStock: 0 });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    const paths = res.body.error.details.map((d) => d.path);
    expect(paths).toEqual(expect.arrayContaining(['saleId', 'totalStock', 'productName', 'startAt']));
  });

  test('400 when endAt is not after startAt', async () => {
    const body = saleBody();
    body.endAt = body.startAt;
    const res = await createSale(body);
    expect(res.status).toBe(400);
    expect(res.body.error.details[0].path).toBe('endAt');
  });

  test('201: computes ₹10,000 sale price and writes MongoDB + Redis', async () => {
    const res = await createSale();
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      saleId: 'diwali-test',
      originalPrice: 2_000_000,
      salePrice: 1_000_000, // ₹10,000 in paise
      discountPct: 50,
      totalStock: 10,
      availableStock: 10,
      waitlistLength: 0,
      holdTtlSec: 600, // default 10 minutes
      status: 'ACTIVE',
    });

    const doc = await ctx.db.collection('sales').findOne({ _id: 'diwali-test' });
    expect(doc).toMatchObject({ soldCount: 0, totalStock: 10, salePrice: 1_000_000, maxWaitlist: 1000 });
    expect(doc.startAt).toBeInstanceOf(Date);

    const k = saleKeys('diwali-test');
    expect(await ctx.redis.get(k.stock)).toBe('10');
    expect(await ctx.redis.hget(k.meta, 'holdTtlMs')).toBe('600000');
  });

  test('409 when the sale already exists', async () => {
    await createSale();
    const res = await createSale();
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('SALE_EXISTS');
  });
});

describe('GET /api/sales/:saleId (view a sale)', () => {
  test('404 for an unknown sale', async () => {
    const res = await request(ctx.app).get('/api/sales/nope');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('SALE_NOT_FOUND');
  });

  test('UPCOMING before the start time, with server time for the countdown', async () => {
    await createSale(saleBody({ startInSec: 3600 }));
    const res = await request(ctx.app).get('/api/sales/diwali-test');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('UPCOMING');
    expect(new Date(res.body.serverTime).getTime()).toBeLessThan(new Date(res.body.startAt).getTime());
  });

  test('ACTIVE once the start time has passed', async () => {
    await createSale(saleBody({ startInSec: -1 }));
    const res = await request(ctx.app).get('/api/sales/diwali-test');
    expect(res.body.status).toBe('ACTIVE');
    expect(res.body.availableStock).toBe(10);
  });

  test('ENDED after the end time', async () => {
    await createSale(saleBody({ startInSec: -7200, durationSec: 3600 }));
    const res = await request(ctx.app).get('/api/sales/diwali-test');
    expect(res.body.status).toBe('ENDED');
  });

  test('SOLD_OUT when no stock is left', async () => {
    await createSale();
    await ctx.redis.set(saleKeys('diwali-test').stock, 0);
    const res = await request(ctx.app).get('/api/sales/diwali-test');
    expect(res.body.status).toBe('SOLD_OUT');
    expect(res.body.availableStock).toBe(0);
  });
});

describe('computeStatus (pure function)', () => {
  const base = { startAtMs: 1000, endAtMs: 2000, stock: 5 };
  test.each([
    [999, 5, 'UPCOMING'],
    [1000, 5, 'ACTIVE'], // exactly 12:00:00.000 is live
    [1999, 0, 'SOLD_OUT'],
    [2000, 5, 'ENDED'], // end time is exclusive
  ])('now=%i stock=%i -> %s', (nowMs, stock, expected) => {
    expect(computeStatus({ ...base, nowMs, stock })).toBe(expected);
  });
});

describe('syncAllToRedis (server boot)', () => {
  test('restores missing Redis settings from MongoDB', async () => {
    await createSale();
    const k = saleKeys('diwali-test');
    await ctx.redis.del(k.meta, k.stock);

    expect(await ctx.services.saleService.syncAllToRedis()).toBe(1);
    expect(await ctx.redis.get(k.stock)).toBe('10');
    expect(await ctx.redis.hget(k.meta, 'totalStock')).toBe('10');
  });

  test('never resets the live stock of a running sale', async () => {
    await createSale();
    const k = saleKeys('diwali-test');
    await ctx.redis.set(k.stock, 3); // 7 units already reserved

    await ctx.services.saleService.syncAllToRedis();
    expect(await ctx.redis.get(k.stock)).toBe('3');
  });
});

describe('fail closed', () => {
  test('503 STORE_UNAVAILABLE when Redis is down, and no half-created sale in MongoDB', async () => {
    const { createApp } = require('../src/app');
    const { createRedis } = require('../src/db/redis');
    const deadRedis = createRedis('redis://127.0.0.1:6399/0');
    const app = createApp({ redis: deadRedis, db: ctx.db });

    const res = await request(app).post('/api/admin/sales').set('X-Admin-Key', ctx.adminKey).send(saleBody());
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('STORE_UNAVAILABLE');
    expect(await ctx.db.collection('sales').countDocuments()).toBe(0);

    const get = await request(app).get('/api/sales/diwali-test');
    expect(get.status).toBe(503);
    deadRedis.disconnect();
  });
});
