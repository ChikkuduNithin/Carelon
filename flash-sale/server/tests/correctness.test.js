/**
 * Phase 1 audit fixes: payment and reservation correctness.
 *   B1  idempotency must not replay a transient answer (404) for 24 h
 *   B2  a hold Redis decided but MongoDB never recorded heals itself
 *   H3  a CONFIRMED purchase can never be turned back into a hold
 *   H1  a free unit with people waiting goes to the head of the line
 *   H2  a failed waitlist write that raced with a promotion gives the unit back
 */
const request = require('supertest');
const { createTestContext, saleBody } = require('./helpers/testContext');
const { expectInvariant } = require('./helpers/invariant');
const { pay } = require('./helpers/gateway');
const { createReconciler } = require('../src/services/reconciler');
const { createReservationService } = require('../src/services/reservationService');
const { createReservationRepo } = require('../src/repositories/reservationRepo');
const { saleKeys } = require('../src/redis/keys');

const SALE = 'diwali-test';
const k = saleKeys(SALE);
const quiet = { log() {}, error() {} };
let ctx;
beforeAll(async () => {
  ctx = await createTestContext();
});
beforeEach(() => ctx.reset());
afterAll(() => ctx.close());

const createSale = (o) =>
  request(ctx.app).post('/api/admin/sales').set('X-Admin-Key', ctx.adminKey).send(saleBody(o)).expect(201);
const reserve = (u) => request(ctx.app).post(`/api/sales/${SALE}/reserve`).set('Authorization', `Bearer ${u}`);
const reservations = () => ctx.db.collection('reservations');
const doc = (u) => reservations().findOne({ userId: u });

describe('B1: idempotency never replays a transient answer', () => {
  test('404 RESERVATION_NOT_FOUND is not cached: the same key succeeds once MongoDB has the record', async () => {
    await createSale();
    const { body } = await reserve('u1').expect(201);
    const saved = await doc('u1');
    await reservations().deleteOne({ userId: 'u1' }); // MongoDB lags: the record is not there yet

    const opts = { idempotencyKey: 'key-lag', paymentRef: 'pay_lag' };
    const first = await pay(ctx.app, body.reservationId, opts).expect(404);
    expect(first.body.error.code).toBe('RESERVATION_NOT_FOUND');

    await reservations().insertOne(saved); // the record lands (e.g. the reconciler wrote it)
    const retry = await pay(ctx.app, body.reservationId, opts).expect(200);
    expect(retry.headers['idempotent-replay']).toBeUndefined(); // really re-ran, not a stale replay
    expect(retry.body.status).toBe('CONFIRMED');
    expect((await ctx.db.collection('sales').findOne({ _id: SALE })).soldCount).toBe(1);
  });

  test('a deterministic 4xx (wrong amount) IS replayed', async () => {
    await createSale();
    const { body } = await reserve('u1').expect(201);
    const opts = { idempotencyKey: 'key-amt', paymentRef: 'pay_amt', amount: 5 };
    await pay(ctx.app, body.reservationId, opts).expect(400);
    const again = await pay(ctx.app, body.reservationId, opts).expect(400);
    expect(again.headers['idempotent-replay']).toBe('true');
  });

  test('the result is stored BEFORE the reply is sent: an instant retry is a replay, never "in progress"', async () => {
    await createSale();
    const { body } = await reserve('u1').expect(201);
    const opts = { idempotencyKey: 'key-fast', paymentRef: 'pay_fast' };
    for (let i = 0; i < 5; i += 1) {
      const res = await pay(ctx.app, body.reservationId, opts);
      expect(res.status).toBe(200);
    }
  });
});

describe('B2: a hold MongoDB missed heals on the next click', () => {
  test('same customer clicks again: the missing MongoDB record is written, payment then works', async () => {
    await createSale();
    const { body } = await reserve('u1').expect(201);
    await reservations().deleteMany({}); // crash between "Redis decided" and "MongoDB recorded"

    const again = await reserve('u1').expect(200);
    expect(again.body.reservationId).toBe(body.reservationId);
    expect(await doc('u1')).toMatchObject({ status: 'RESERVED', reservationId: body.reservationId });
    await pay(ctx.app, body.reservationId).expect(200);
  });

  test('if MongoDB is still down the hold is KEPT and the customer is told to retry (503)', async () => {
    await createSale();
    const { body } = await reserve('u1').expect(201);
    await reservations().deleteMany({});
    const brokenDb = {
      collection: (name) =>
        name === 'reservations'
          ? { findOne: async () => null, updateOne: async () => Promise.reject(new Error('MongoDB down')) }
          : ctx.db.collection(name),
    };
    const svc = createReservationService({ db: brokenDb, redis: ctx.redis, logger: quiet });
    await expect(svc.reserve(SALE, 'u1')).rejects.toMatchObject({ status: 503, code: 'DB_UNAVAILABLE' });
    expect(await ctx.redis.hget(k.holdIds, 'u1')).toBe(body.reservationId); // nothing was released
    await expectInvariant(ctx.redis, SALE);
  });

  test('a duplicate click on a healthy hold writes nothing', async () => {
    await createSale();
    await reserve('u1').expect(201);
    const before = await doc('u1');
    await reserve('u1').expect(200);
    expect((await doc('u1')).updatedAt).toEqual(before.updatedAt);
  });
});

describe('H3: a purchase is final', () => {
  test('no reservation write can turn a CONFIRMED document back into RESERVED', async () => {
    await createSale();
    const { body } = await reserve('u1').expect(201);
    await pay(ctx.app, body.reservationId).expect(200);

    const repo = createReservationRepo(ctx.db);
    const written = await repo.markReserved(SALE, 'u1', 999_999, { reservationId: 'x', expiresAt: new Date(Date.now() + 1e6) });
    expect(written).toBe(false);
    expect(await repo.markReleased(SALE, 'u1', 999_999, 'EXPIRED')).toBe(false);
    expect(await repo.markWaitlisted(SALE, 'u1', 999_999)).toBe(false);
    expect(await doc('u1')).toMatchObject({ status: 'CONFIRMED', reservationId: body.reservationId });
  });

  test('Redis lost the confirmation (paid in MongoDB, still a hold in Redis): the reconciler replays it', async () => {
    await createSale();
    const { body } = await reserve('u1').expect(201);
    await pay(ctx.app, body.reservationId).expect(200);
    // Simulate an AOF restart that dropped the last second: the unit is a hold again.
    await ctx.redis.hdel(k.buyers, 'u1');
    await ctx.redis.zadd(k.holds, Date.now() + 600_000, 'u1');
    await ctx.redis.hset(k.holdIds, 'u1', body.reservationId);

    const r = createReconciler({ db: ctx.db, redis: ctx.redis, graceMs: 0, logger: quiet });
    expect(await r.reconcileSale(SALE)).toMatchObject({ confirmationsReplayed: 1, holdsRecorded: 0 });
    expect(await doc('u1')).toMatchObject({ status: 'CONFIRMED' }); // NOT regressed to RESERVED
    expect(await expectInvariant(ctx.redis, SALE)).toMatchObject({ stock: 9, holds: 0, buyers: 1 });
  });
});

describe('H1: waitlist fairness', () => {
  test('a free unit while people wait goes to the head of the line; the newcomer queues behind and both are recorded', async () => {
    await createSale({ totalStock: 1 });
    await reserve('u1').expect(201);
    await reserve('w1').expect(202);
    await reserve('w2').expect(202);
    // Anomaly: u1's hold vanished and a unit is free while w1, w2 wait.
    await ctx.redis.zrem(k.holds, 'u1');
    await ctx.redis.hdel(k.holdIds, 'u1');
    await ctx.redis.set(k.stock, 1);

    const late = await reserve('late').expect(202);
    expect(late.body).toEqual({ status: 'WAITLISTED', position: 2 }); // behind w2
    expect(await ctx.redis.hget(k.holdIds, 'w1')).toBeTruthy();
    expect(await ctx.redis.hget(k.holdIds, 'late')).toBeNull();
    expect(await doc('w1')).toMatchObject({ status: 'RESERVED' });
    expect(await doc('late')).toMatchObject({ status: 'WAITLISTED' });
    expect((await expectInvariant(ctx.redis, SALE)).waitlist).toBe(2);
  });
});

describe('H2: waitlist rollback that races with a promotion', () => {
  test('the customer was promoted between the Lua call and the rollback: the unit is given back, nothing is stranded', async () => {
    await createSale({ totalStock: 1 });
    const { body: u1 } = await reserve('u1').expect(201);

    // MongoDB fails the waitlist write for u2, but first u1 cancels, which promotes u2.
    const racingDb = {
      collection: (name) =>
        name === 'reservations'
          ? {
              findOne: (...a) => ctx.db.collection(name).findOne(...a),
              updateOne: async (filter, ...rest) => {
                if (filter.userId === 'u2' && !racingDb.done) {
                  racingDb.done = true;
                  await ctx.services.reservationService.cancel(u1.reservationId, 'u1'); // promotes u2
                  throw new Error('MongoDB write failed');
                }
                return ctx.db.collection(name).updateOne(filter, ...rest);
              },
            }
          : ctx.db.collection(name),
    };
    const svc = createReservationService({ db: racingDb, redis: ctx.redis, logger: quiet });
    await expect(svc.reserve(SALE, 'u2')).rejects.toMatchObject({ status: 503, code: 'DB_UNAVAILABLE' });

    // u2 was told "nothing held", and indeed nothing is: the unit is back in stock.
    expect(await ctx.redis.hget(k.holdIds, 'u2')).toBeNull();
    expect(await expectInvariant(ctx.redis, SALE)).toMatchObject({ stock: 1, holds: 0, waitlist: 0 });
  });
});
