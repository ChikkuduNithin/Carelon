const request = require('supertest');
const { MongoClient } = require('mongodb');
const config = require('../src/config');
const { createApp } = require('../src/app');
const { createReconciler } = require('../src/services/reconciler');
const { createTestContext, saleBody } = require('./helpers/testContext');
const { expectInvariant } = require('./helpers/invariant');
const { pay } = require('./helpers/gateway');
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
const reserve = (u, app = ctx.app) => request(app).post(`/api/sales/${SALE}/reserve`).set('Authorization', `Bearer ${u}`);
const me = (u) => request(ctx.app).get(`/api/sales/${SALE}/reservations/me`).set('Authorization', `Bearer ${u}`);
const admin = (path) => request(ctx.app).post(`/api/admin/sales/${SALE}/${path}`).set('X-Admin-Key', ctx.adminKey);
const doc = (u) => ctx.db.collection('reservations').findOne({ userId: u });

/** Everything Redis knows about the sale, in a comparable form. */
async function snapshot() {
  const [stock, holds, holdIds, waitlist, buyers] = await Promise.all([
    ctx.redis.get(k.stock),
    ctx.redis.zrange(k.holds, 0, -1, 'WITHSCORES'),
    ctx.redis.hgetall(k.holdIds),
    ctx.redis.zrange(k.waitlist, 0, -1),
    ctx.redis.hgetall(k.buyers),
  ]);
  return { stock, holds, holdIds, waitlist, buyers };
}

/** 3 phones: u1 paid, u2 + u3 holding, w1 w2 w3 waiting. */
async function busySale() {
  await createSale({ totalStock: 3 });
  const { body: u1 } = await reserve('u1');
  await reserve('u2');
  await reserve('u3');
  for (const w of ['w1', 'w2', 'w3']) await reserve(w);
  await pay(ctx.app, u1.reservationId).expect(200);
}

describe('rate limiting', () => {
  test('a customer gets 429 after 3 clicks in one second; other customers are unaffected', async () => {
    await createSale();
    const app = createApp({ redis: ctx.redis, db: ctx.db, config: { ...config, reserveRateLimitPerSec: 3 } });
    // Align to the start of a second so all 4 calls land in the same window.
    await new Promise((r) => setTimeout(r, 1000 - (Date.now() % 1000) + 10));

    const statuses = [];
    for (let i = 0; i < 4; i += 1) statuses.push((await reserve('u1', app)).status);
    expect(statuses).toEqual([201, 200, 200, 429]);

    const blocked = await reserve('u1', app);
    expect(blocked.headers['retry-after']).toBe('1');
    expect((await reserve('u2', app)).status).toBe(201);
  });
});

describe('Redis loses all its data (disaster recovery)', () => {
  test('rebuild-cache restores stock, holds, waitlist order and buyers exactly', async () => {
    await busySale();
    const before = await snapshot();

    await ctx.redis.flushdb(); // Redis crashed and came back empty
    // The sale still exists (MongoDB), only its live state is gone: "retry", not "not found".
    const gone = await request(ctx.app).get(`/api/sales/${SALE}`);
    expect([gone.status, gone.body.error.code]).toEqual([503, 'SALE_STATE_UNAVAILABLE']);

    const res = await admin('rebuild-cache').expect(200);
    expect(res.body).toMatchObject({ stock: 0, holds: 2, waitlist: 3, buyers: 1 });
    expect(await snapshot()).toEqual(before);
    await expectInvariant(ctx.redis, SALE);

    // The sale keeps working: u2 cancels -> w1 (first in line) is promoted.
    const u2 = await doc('u2');
    await request(ctx.app).delete(`/api/reservations/${u2.reservationId}`).set('Authorization', 'Bearer u2').expect(200);
    expect((await me('w1')).body.status).toBe('RESERVED');
    expect((await me('w2')).body).toEqual({ status: 'WAITLISTED', position: 1 });
    // ...and a paid customer still cannot buy twice.
    expect((await reserve('u1')).body.error.code).toBe('ALREADY_PURCHASED');
  });

  test('server boot rebuilds automatically when Redis is empty', async () => {
    await busySale();
    const before = await snapshot();
    await ctx.redis.flushdb();

    await ctx.services.saleService.syncAllToRedis();
    expect(await snapshot()).toEqual(before);
  });

  test('server boot does NOT touch a live sale whose Redis state exists', async () => {
    await busySale();
    const before = await snapshot();
    await ctx.services.saleService.syncAllToRedis();
    expect(await snapshot()).toEqual(before);
  });

  test('new arrivals after a rebuild queue BEHIND the existing waitlist', async () => {
    await busySale();
    await ctx.redis.flushdb();
    await admin('rebuild-cache').expect(200);
    expect((await reserve('late')).body).toEqual({ status: 'WAITLISTED', position: 4 });
  });
});

describe('reconciler repairs Redis <-> MongoDB drift (e.g. a crash mid-request)', () => {
  const reconciler = () => createReconciler({ db: ctx.db, redis: ctx.redis, graceMs: 0, logger: { log() {}, error() {} } });

  test('a hold that exists only in Redis gets recorded in MongoDB', async () => {
    await createSale();
    // Lua ran, then the server died before the MongoDB write.
    await ctx.redis.reserveUnit(k.meta, k.stock, k.holds, k.holdIds, k.waitlist, k.buyers, k.seq, 'u1', 'r-crash');
    expect(await doc('u1')).toBeNull();

    const fixed = await reconciler().reconcileSale(SALE);
    expect(fixed.holdsRecorded).toBe(1);
    expect(await doc('u1')).toMatchObject({ status: 'RESERVED', reservationId: 'r-crash' });
  });

  test('a waitlist entry that exists only in Redis gets recorded', async () => {
    await createSale({ totalStock: 1 });
    await reserve('u1');
    await ctx.redis.reserveUnit(k.meta, k.stock, k.holds, k.holdIds, k.waitlist, k.buyers, k.seq, 'w1', 'x');
    expect((await reconciler().reconcileSale(SALE)).waitlistRecorded).toBe(1);
    expect(await doc('w1')).toMatchObject({ status: 'WAITLISTED' });
  });

  test('MongoDB says RESERVED but Redis released it -> closed as EXPIRED', async () => {
    await createSale();
    const { body } = await reserve('u1');
    // Released in Redis, then the MongoDB status write was lost.
    await ctx.redis.releaseUnit(k.meta, k.stock, k.holds, k.holdIds, k.waitlist, k.seq, 'u1', body.reservationId, 'p', '0');

    expect((await reconciler().reconcileSale(SALE)).staleHoldsClosed).toBe(1);
    expect((await doc('u1')).status).toBe('EXPIRED');
  });

  test('a consistent sale needs no repairs', async () => {
    await busySale();
    expect(await reconciler().reconcileSale(SALE)).toEqual({
      rebuilt: false,
      holdsRecorded: 0,
      waitlistRecorded: 0,
      staleHoldsClosed: 0,
      unrecordedPurchases: 0,
      orphanHoldsSkipped: 0,
      confirmationsReplayed: 0,
    });
  });

  test('records younger than the grace period are left alone (their write may be in flight)', async () => {
    await createSale();
    await ctx.redis.reserveUnit(k.meta, k.stock, k.holds, k.holdIds, k.waitlist, k.buyers, k.seq, 'u1', 'r1');
    const r = createReconciler({ db: ctx.db, redis: ctx.redis, graceMs: 30_000 });
    expect((await r.reconcileSale(SALE)).holdsRecorded).toBe(0);
  });
});

describe('MongoDB down', () => {
  test('status lookup that needs MongoDB returns 503 DB_UNAVAILABLE, not 500', async () => {
    await createSale();
    const dead = new MongoClient('mongodb://127.0.0.1:27099', { serverSelectionTimeoutMS: 300 });
    const app = createApp({ redis: ctx.redis, db: dead.db('x') });
    const res = await request(app).get(`/api/sales/${SALE}/reservations/me`).set('Authorization', 'Bearer u1');
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('DB_UNAVAILABLE');
    await dead.close();
  });
});
