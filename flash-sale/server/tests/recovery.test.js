/**
 * Phase 2 audit fixes: Redis recovery must never destroy a live sale.
 *   B3  conditional rebuild (rebuild-swap.lua) + per-sale rebuild lock
 */
const request = require('supertest');
const { createTestContext, saleBody } = require('./helpers/testContext');
const { expectInvariant } = require('./helpers/invariant');
const { saleKeys } = require('../src/redis/keys');

const SALE = 'diwali-test';
const k = saleKeys(SALE);
let ctx;
beforeAll(async () => {
  ctx = await createTestContext();
});
beforeEach(() => ctx.reset());
afterAll(() => ctx.close());

const createSale = (o) =>
  request(ctx.app).post('/api/admin/sales').set('X-Admin-Key', ctx.adminKey).send(saleBody(o)).expect(201);
const reserve = (u) => request(ctx.app).post(`/api/sales/${SALE}/reserve`).set('Authorization', `Bearer ${u}`);
const admin = (path) => request(ctx.app).post(`/api/admin/sales/${SALE}/${path}`).set('X-Admin-Key', ctx.adminKey);
const svc = () => ctx.services.saleService;

describe('B3: a rebuild never overwrites a sale that is already live', () => {
  test('the swap script refuses when meta and stock exist (a stale snapshot cannot wipe live holds)', async () => {
    await createSale();
    for (const u of ['u1', 'u2', 'u3']) await reserve(u).expect(201);

    // A slow second server arrives with an OLD snapshot: "10 free, nobody holding".
    const stale = await ctx.redis.swapRebuilt(
      k.meta, k.stock, k.holds, k.holdIds, k.waitlist, k.buyers, k.seq,
      'x1', 'x2', 'x3', 'x4',
      '0', 10, 0, 'startAtMs', '1', 'endAtMs', '2', 'holdTtlMs', '3', 'maxWaitlist', '4', 'totalStock', '10'
    );
    expect(stale).toBe(0);
    expect(await expectInvariant(ctx.redis, SALE)).toMatchObject({ stock: 7, holds: 3 });
  });

  test('two servers rebuild after a Redis wipe at the same time: exactly one sale state, customers keep their holds', async () => {
    await createSale();
    for (const u of ['u1', 'u2', 'u3']) await reserve(u).expect(201);
    await ctx.redis.flushdb();

    const results = await Promise.allSettled([svc().rebuildRedisFromMongo(SALE), svc().rebuildRedisFromMongo(SALE)]);
    expect(results.filter((r) => r.status === 'fulfilled' && !r.value.skipped)).toHaveLength(1); // one rebuilt
    for (const r of results.filter((x) => x.status === 'rejected')) expect(r.reason.code).toBe('REBUILD_IN_PROGRESS');
    expect(await expectInvariant(ctx.redis, SALE)).toMatchObject({ stock: 7, holds: 3 });
    expect(await ctx.redis.exists(k.rebuildLock)).toBe(0); // the lock was released
  });

  test('a rebuild that arrives AFTER the sale came back to life does nothing', async () => {
    await createSale();
    await reserve('u1').expect(201);
    await ctx.redis.flushdb();
    await svc().rebuildRedisFromMongo(SALE); // server A rebuilds; customers resume
    await reserve('u2').expect(201); // a hold MongoDB already has, and Redis state moves on
    await ctx.db.collection('reservations').deleteOne({ userId: 'u2' }); // ...but MongoDB lags behind Redis

    // Server B (stale) runs the automatic path: nothing to do, live state intact.
    expect(await svc().ensureRedisState(SALE)).toBe(false);
    expect(await svc().rebuildRedisFromMongo(SALE)).toEqual({ saleId: SALE, skipped: true });
    expect(await expectInvariant(ctx.redis, SALE)).toMatchObject({ stock: 8, holds: 2 });
  });

  test('admin rebuild-cache on a healthy sale is skipped; ?force=1 overwrites it', async () => {
    await createSale();
    await reserve('u1').expect(201);
    expect((await admin('rebuild-cache').expect(200)).body).toEqual({ saleId: SALE, skipped: true });
    expect(await expectInvariant(ctx.redis, SALE)).toMatchObject({ stock: 9, holds: 1 });

    await ctx.redis.zrem(k.holds, 'u1'); // corrupt it on purpose
    await ctx.redis.hdel(k.holdIds, 'u1');
    await ctx.redis.set(k.stock, 10);
    const forced = await request(ctx.app)
      .post(`/api/admin/sales/${SALE}/rebuild-cache?force=1`)
      .set('X-Admin-Key', ctx.adminKey)
      .expect(200);
    expect(forced.body).toMatchObject({ stock: 9, holds: 1 });
    await expectInvariant(ctx.redis, SALE);
  });

  test('another server holds the rebuild lock: 409 for an operator, a quiet "false" for the automatic path', async () => {
    await createSale();
    await ctx.redis.flushdb();
    await ctx.redis.set(k.rebuildLock, 'someone-else', 'PX', 30_000);

    await expect(svc().rebuildRedisFromMongo(SALE)).rejects.toMatchObject({ status: 409, code: 'REBUILD_IN_PROGRESS' });
    expect(await svc().ensureRedisState(SALE)).toBe(false);
    expect(await ctx.redis.get(k.rebuildLock)).toBe('someone-else'); // we never delete a lock we do not own
  });

  test('a crashed rebuilder cannot block the sale forever: the lock has an expiry', async () => {
    await createSale();
    await ctx.redis.flushdb();
    await ctx.redis.set(k.rebuildLock, 'crashed', 'PX', 100);
    await new Promise((r) => setTimeout(r, 150));
    expect(await svc().ensureRedisState(SALE)).toBe(true);
    await expectInvariant(ctx.redis, SALE);
  });
});
