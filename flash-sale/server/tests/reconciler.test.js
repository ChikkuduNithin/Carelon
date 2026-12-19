const request = require('supertest');
const { createReconciler } = require('../src/services/reconciler');
const { createTestContext, saleBody } = require('./helpers/testContext');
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
const doc = (u) => ctx.db.collection('reservations').findOne({ userId: u });
const reservationsColl = () => ctx.db.collection('reservations');

describe('[audit] reconciler: orphan holds (in k.holds, no reservation id in k.holdIds)', () => {
  test('are skipped and reported, never written to MongoDB with a null reservationId', async () => {
    await createSale();
    const errors = [];
    const r = createReconciler({ db: ctx.db, redis: ctx.redis, graceMs: 0, logger: { log() {}, error: (m) => errors.push(m) } });
    // A legitimate hold that MongoDB missed (Lua ran, server died before the write) ...
    await ctx.redis.reserveUnit(k.meta, k.stock, k.holds, k.holdIds, k.waitlist, k.buyers, k.seq, 'u1', 'r-crash');
    // ... and two corrupted holds with no reservation id behind them.
    const future = Date.now() + 60_000;
    await ctx.redis.zadd(k.holds, future, 'orphan1', future, 'orphan2');

    const fixed = await r.reconcileSale(SALE);
    expect(fixed).toMatchObject({ holdsRecorded: 1, orphanHoldsSkipped: 2 });
    expect(await doc('u1')).toMatchObject({ status: 'RESERVED', reservationId: 'r-crash' });
    expect(await doc('orphan1')).toBeNull();
    expect(await doc('orphan2')).toBeNull();
    expect(await reservationsColl().countDocuments({ reservationId: null })).toBe(0);
    expect(errors.filter((m) => m.includes('no reservation id'))).toHaveLength(2);
  });

  test('a second run is stable: no crash, no duplicate-key error, same report', async () => {
    await createSale();
    const r = createReconciler({ db: ctx.db, redis: ctx.redis, graceMs: 0, logger: { log() {}, error() {} } });
    const future = Date.now() + 60_000;
    await ctx.redis.zadd(k.holds, future, 'orphan1', future, 'orphan2');
    await expect(r.reconcileSale(SALE)).resolves.toMatchObject({ holdsRecorded: 0, orphanHoldsSkipped: 2 });
    await expect(r.reconcileSale(SALE)).resolves.toMatchObject({ holdsRecorded: 0, orphanHoldsSkipped: 2 });
    expect(await reservationsColl().countDocuments()).toBe(0);
  });

  test('tick() does not throw with orphans present', async () => {
    await createSale();
    const r = createReconciler({ db: ctx.db, redis: ctx.redis, graceMs: 0, logger: { log() {}, error() {} } });
    await ctx.redis.zadd(k.holds, Date.now() + 60_000, 'orphan1');
    await expect(r.tick()).resolves.toBeUndefined();
  });
});

describe('[audit] reconciler: grace period for Redis holds uses the Redis clock', () => {
  test('app server clock 1 h AHEAD of Redis: a fresh Redis-only hold is still inside the grace period', async () => {
    await createSale();
    await ctx.redis.reserveUnit(k.meta, k.stock, k.holds, k.holdIds, k.waitlist, k.buyers, k.seq, 'u1', 'r1');
    const realNow = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(realNow + HOUR);

    const r = createReconciler({ db: ctx.db, redis: ctx.redis, graceMs: 30_000, logger: { log() {}, error() {} } });
    // With Date.now() the hold would look an hour old and be recorded prematurely.
    expect((await r.reconcileSale(SALE)).holdsRecorded).toBe(0);
  });

  test('app server clock 1 h BEHIND Redis: an old Redis-only hold is still recorded on time', async () => {
    // A long TTL so that "held 2 minutes ago" is still a live hold.
    await createSale({ holdTtlSec: 600 });
    await ctx.redis.reserveUnit(k.meta, k.stock, k.holds, k.holdIds, k.waitlist, k.buyers, k.seq, 'u1', 'r1');
    // Backdate the hold by 2 minutes in Redis terms.
    const score = Number(await ctx.redis.zscore(k.holds, 'u1'));
    await ctx.redis.zadd(k.holds, score - 120_000, 'u1');
    const realNow = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(realNow - HOUR);

    const r = createReconciler({ db: ctx.db, redis: ctx.redis, graceMs: 30_000, logger: { log() {}, error() {} } });
    // With Date.now() the hold would look like it was made in the future and never be recorded.
    expect((await r.reconcileSale(SALE)).holdsRecorded).toBe(1);
    expect(await doc('u1')).toMatchObject({ status: 'RESERVED', reservationId: 'r1' });
  });

  test('stale MongoDB RESERVED rows are still closed (updatedAt is compared with the Node clock that wrote it)', async () => {
    await createSale();
    const { body } = await reserve('u1').expect(201);
    await ctx.redis.releaseUnit(k.meta, k.stock, k.holds, k.holdIds, k.waitlist, k.seq, 'u1', body.reservationId, 'p', '0');
    await reservationsColl().updateOne({ userId: 'u1' }, { $set: { updatedAt: new Date(Date.now() - 60_000) } });

    const r = createReconciler({ db: ctx.db, redis: ctx.redis, graceMs: 30_000, logger: { log() {}, error() {} } });
    expect((await r.reconcileSale(SALE)).staleHoldsClosed).toBe(1);
    expect((await doc('u1')).status).toBe('EXPIRED');
  });
});
