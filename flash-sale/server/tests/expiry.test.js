const request = require('supertest');
const { createTestContext, saleBody } = require('./helpers/testContext');
const { expectInvariant } = require('./helpers/invariant');
const { createExpiryWorker } = require('../src/services/expiryWorker');

const SALE = 'diwali-test';
let ctx;
beforeAll(async () => {
  ctx = await createTestContext();
});
beforeEach(() => ctx.reset());
afterAll(() => ctx.close());

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const createSale = (o) =>
  request(ctx.app).post('/api/admin/sales').set('X-Admin-Key', ctx.adminKey).send(saleBody(o)).expect(201);
const reserve = (u) => request(ctx.app).post(`/api/sales/${SALE}/reserve`).set('Authorization', `Bearer ${u}`);
const me = (u) => request(ctx.app).get(`/api/sales/${SALE}/reservations/me`).set('Authorization', `Bearer ${u}`);
const cancel = (rid, u) => request(ctx.app).delete(`/api/reservations/${rid}`).set('Authorization', `Bearer ${u}`);
const releaseExpired = (saleId = SALE) =>
  request(ctx.app).post(`/api/admin/sales/${saleId}/release-expired`).set('X-Admin-Key', ctx.adminKey);
const doc = (u) => ctx.db.collection('reservations').findOne({ userId: u });

describe('unpaid hold expires (hold TTL shortened to 1 s for the test)', () => {
  test('u1 does not pay: unit goes to waitlist #1 (u2), u3 moves up to #1', async () => {
    await createSale({ totalStock: 1, holdTtlSec: 1 });
    await reserve('u1').expect(201);
    await reserve('u2').expect(202);
    await reserve('u3').expect(202);

    await sleep(1100);
    const res = await releaseExpired().expect(200);
    expect(res.body).toEqual({ released: 1, promoted: 1 });

    expect((await me('u1')).body.status).toBe('EXPIRED');
    expect((await doc('u1')).status).toBe('EXPIRED');
    expect((await me('u2')).body.status).toBe('RESERVED');
    expect((await doc('u2')).status).toBe('RESERVED');
    expect((await me('u3')).body).toEqual({ status: 'WAITLISTED', position: 1 });
    await expectInvariant(ctx.redis, SALE);
  });

  test('a burst of 40 expiries is released side by side: every unit goes to a different waiter, none twice', async () => {
    await createSale({ totalStock: 40, holdTtlSec: 1 });
    await Promise.all(Array.from({ length: 40 }, (_, i) => reserve(`w${i}`).expect(201)));
    await Promise.all(Array.from({ length: 40 }, (_, i) => reserve(`q${i}`).expect(202)));
    await sleep(1100);
    const res = await releaseExpired().expect(200);
    expect(res.body).toEqual({ released: 40, promoted: 40 });
    const holders = (await ctx.redis.zrange(`sale:{${SALE}}:holds`, 0, -1)).sort();
    expect(holders).toEqual(Array.from({ length: 40 }, (_, i) => `q${i}`).sort());
    expect(await ctx.db.collection('reservations').countDocuments({ status: 'RESERVED' })).toBe(40);
    expect(await ctx.db.collection('reservations').countDocuments({ status: 'EXPIRED' })).toBe(40);
    await expectInvariant(ctx.redis, SALE);
  });

  test('nobody waiting: the expired unit goes back to stock', async () => {
    await createSale({ totalStock: 2, holdTtlSec: 1 });
    await reserve('u1');
    await sleep(1100);
    expect((await releaseExpired()).body).toEqual({ released: 1, promoted: 0 });
    expect(await expectInvariant(ctx.redis, SALE)).toMatchObject({ stock: 2, holds: 0 });
  });

  test('a hold that has NOT expired is never released by the sweep', async () => {
    await createSale({ totalStock: 2 }); // 10-minute holds
    await reserve('u1');
    expect((await releaseExpired()).body).toEqual({ released: 0, promoted: 0 });
    expect((await me('u1')).body.status).toBe('RESERVED');
  });

  test('expiredOnly is checked inside Lua: releasing a live hold in sweeper mode is a no-op', async () => {
    await createSale();
    const { body } = await reserve('u1');
    const r = await ctx.services.reservationService.releaseHold(SALE, 'u1', body.reservationId, { expiredOnly: true });
    expect(r.outcome).toBe('NOOP');
  });

  test('the background worker releases expired holds on its own', async () => {
    await createSale({ totalStock: 1, holdTtlSec: 1 });
    await reserve('u1');
    await reserve('u2');
    const worker = createExpiryWorker({
      db: ctx.db,
      redis: ctx.redis,
      reservationService: ctx.services.reservationService,
      intervalMs: 200,
      logger: { log: () => {}, error: () => {} },
    });
    worker.start();
    try {
      await sleep(1600);
    } finally {
      worker.stop();
    }
    expect((await me('u1')).body.status).toBe('EXPIRED');
    expect((await me('u2')).body.status).toBe('RESERVED');
  });

  test('two sweepers running at the same time never double-release', async () => {
    await createSale({ totalStock: 5, holdTtlSec: 1 });
    for (const u of ['u1', 'u2', 'u3', 'u4', 'u5']) await reserve(u);
    for (const u of ['w1', 'w2']) await reserve(u);
    await sleep(1100);

    const sweeps = await Promise.all([1, 2, 3].map(() => ctx.services.expiryWorker.sweepSale(SALE)));
    const totalReleased = sweeps.reduce((n, s) => n + s.released, 0);
    expect(totalReleased).toBe(5); // each of the 5 holds released exactly once
    // w1, w2 were promoted with FRESH holds, which must not be swept.
    expect(await expectInvariant(ctx.redis, SALE)).toMatchObject({ stock: 3, holds: 2, waitlist: 0 });
  });

  test('404 for an unknown sale, 401 without the admin key', async () => {
    expect((await releaseExpired('nope')).status).toBe(404);
    expect((await request(ctx.app).post(`/api/admin/sales/${SALE}/release-expired`)).status).toBe(401);
  });
});

describe('DELETE /api/reservations/:id (customer cancels)', () => {
  test('owner cancels: unit goes to waitlist #1, MongoDB says CANCELLED', async () => {
    await createSale({ totalStock: 1 });
    const { body } = await reserve('u1');
    await reserve('u2');

    const res = await cancel(body.reservationId, 'u1').expect(200);
    expect(res.body).toEqual({ status: 'CANCELLED', released: true, promotedUserId: 'u2' });
    expect((await doc('u1')).status).toBe('CANCELLED');
    expect((await me('u2')).body.status).toBe('RESERVED');
    await expectInvariant(ctx.redis, SALE);
  });

  test('cancelling twice is safe (idempotent)', async () => {
    await createSale();
    const { body } = await reserve('u1');
    await cancel(body.reservationId, 'u1').expect(200);
    const again = await cancel(body.reservationId, 'u1').expect(200);
    expect(again.body).toEqual({ status: 'CANCELLED', released: false });
    expect(await expectInvariant(ctx.redis, SALE)).toMatchObject({ stock: 10 });
  });

  test("403 for someone else's reservation, 404 for an unknown one", async () => {
    await createSale();
    const { body } = await reserve('u1');
    expect((await cancel(body.reservationId, 'u2')).status).toBe(403);
    expect((await cancel('does-not-exist', 'u1')).status).toBe(404);
    expect((await me('u1')).body.status).toBe('RESERVED');
  });

  test('after cancelling, the customer can click again (joins the back of the queue)', async () => {
    await createSale({ totalStock: 1 });
    const { body } = await reserve('u1');
    await reserve('u2');
    await cancel(body.reservationId, 'u1');
    const again = await reserve('u1').expect(202);
    expect(again.body).toEqual({ status: 'WAITLISTED', position: 1 });
    expect((await doc('u1')).status).toBe('WAITLISTED');
  });
});
