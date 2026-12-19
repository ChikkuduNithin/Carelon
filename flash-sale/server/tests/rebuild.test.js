const request = require('supertest');
const { createTestContext, saleBody } = require('./helpers/testContext');
const { expectInvariant } = require('./helpers/invariant');
const { saleKeys } = require('../src/redis/keys');

const SALE = 'diwali-test';
const k = saleKeys(SALE);
const HOUR = 3_600_000;
let ctx;
beforeAll(async () => {
  ctx = await createTestContext();
});
beforeEach(() => ctx.reset());
afterEach(() => jest.restoreAllMocks());
afterAll(() => ctx.close());

const createSale = (o) =>
  request(ctx.app).post('/api/admin/sales').set('X-Admin-Key', ctx.adminKey).send(saleBody(o)).expect(201);
const reserve = (u) => request(ctx.app).post(`/api/sales/${SALE}/reserve`).set('Authorization', `Bearer ${u}`);
const rebuild = () => ctx.services.saleService.rebuildRedisFromMongo(SALE);

describe('[audit] rebuildRedisFromMongo', () => {
  test(
    'a very large waitlist (150,000 people) rebuilds without a stack overflow, in order, seq above everyone',
    async () => {
      await createSale({ totalStock: 1, maxWaitlist: 1_000_000 });
      await reserve('u1').expect(201);
      const N = 150_000;
      const now = new Date();
      const docs = Array.from({ length: N }, (_, i) => ({
        saleId: SALE,
        userId: `w${i}`,
        status: 'WAITLISTED',
        waitlistSeq: 100 + i,
        lastSeq: 100 + i,
        createdAt: now,
        updatedAt: now,
      }));
      await ctx.db.collection('reservations').insertMany(docs, { ordered: false });
      await ctx.redis.flushdb(); // Redis lost everything

      const result = await rebuild();
      expect(result).toMatchObject({ stock: 0, holds: 1, waitlist: N, buyers: 0, seq: 100 + N - 1 });
      expect(await ctx.redis.zcard(k.waitlist)).toBe(N);
      expect(await ctx.redis.zrange(k.waitlist, 0, 1)).toEqual(['w0', 'w1']);
      expect(Number(await ctx.redis.get(k.seq))).toBe(100 + N - 1);
      // Staged keys were swapped in and carry no leftover TTL; nothing staged is left behind.
      expect(await ctx.redis.pttl(k.waitlist)).toBe(-1);
      expect(await ctx.redis.keys('*:rebuild:*')).toEqual([]);
      await expectInvariant(ctx.redis, SALE);
    },
    120_000
  );

  test('app server clock 1 h AHEAD of Redis: unexpired holds are still restored (Redis TIME decides)', async () => {
    await createSale({ holdTtlSec: 600 });
    for (const u of ['u1', 'u2']) await reserve(u).expect(201);
    await ctx.redis.flushdb();

    const realNow = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(realNow + HOUR);
    const result = await rebuild();
    // With Date.now() both 10-minute holds would look expired and silently go back to stock.
    expect(result).toMatchObject({ stock: 8, holds: 2 });
    expect(await ctx.redis.hget(k.holdIds, 'u1')).toBeTruthy();
    await expectInvariant(ctx.redis, SALE);
  });

  test('app server clock 1 h BEHIND Redis: holds that expired by the Redis clock are NOT restored', async () => {
    await createSale({ holdTtlSec: 600 });
    const { body } = await reserve('u1').expect(201);
    // Expired 1 minute ago, by the real (Redis) clock.
    await ctx.db
      .collection('reservations')
      .updateOne({ reservationId: body.reservationId }, { $set: { expiresAt: new Date(Date.now() - 60_000) } });
    await ctx.redis.flushdb();

    const realNow = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(realNow - HOUR);
    const result = await rebuild();
    expect(result).toMatchObject({ stock: 10, holds: 0 });
    await expectInvariant(ctx.redis, SALE);
  });
});
