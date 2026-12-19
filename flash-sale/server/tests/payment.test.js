const request = require('supertest');
const { createTestContext, saleBody } = require('./helpers/testContext');
const { expectInvariant } = require('./helpers/invariant');
const { gatewayCall, pay, payFail } = require('./helpers/gateway');
const { saleKeys } = require('../src/redis/keys');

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
const saleDoc = () => ctx.db.collection('sales').findOne({ _id: SALE });
const orders = () => ctx.db.collection('orders');

describe('payment succeeds', () => {
  test('hold becomes an order: MongoDB soldCount 1, customer sees CONFIRMED', async () => {
    await createSale();
    const { body: held } = await reserve('u1').expect(201);

    const res = await pay(ctx.app, held.reservationId).expect(200);
    expect(res.body).toMatchObject({ status: 'CONFIRMED', reservationId: held.reservationId });

    expect((await me('u1')).body).toEqual({ status: 'CONFIRMED', reservationId: held.reservationId, orderId: res.body.orderId });
    expect(await saleDoc()).toMatchObject({ soldCount: 1, confirmedReservationIds: [held.reservationId] });
    expect(await orders().countDocuments({ status: 'CONFIRMED' })).toBe(1);
    expect(await expectInvariant(ctx.redis, SALE)).toMatchObject({ stock: 9, holds: 0, buyers: 1 });
  });

  test('a buyer cannot reserve a second phone', async () => {
    await createSale();
    const { body } = await reserve('u1');
    await pay(ctx.app, body.reservationId).expect(200);
    expect((await reserve('u1')).body.error.code).toBe('ALREADY_PURCHASED');
  });

  test('all 10 winners pay at the same time: exactly 10 sold', async () => {
    await createSale();
    const held = await Promise.all(Array.from({ length: 10 }, (_, i) => reserve(`u${i + 1}`)));
    const paid = await Promise.all(held.map((r) => pay(ctx.app, r.body.reservationId)));
    expect(paid.every((r) => r.status === 200)).toBe(true);
    expect((await saleDoc()).soldCount).toBe(10);
    expect(await expectInvariant(ctx.redis, SALE)).toMatchObject({ stock: 0, holds: 0, buyers: 10 });
  });
});

describe('idempotency: the gateway retries', () => {
  test('same Idempotency-Key: the stored response is replayed, nothing runs twice', async () => {
    await createSale();
    const { body } = await reserve('u1');
    const opts = { paymentRef: 'pay_1', idempotencyKey: 'key-1' };

    const first = await pay(ctx.app, body.reservationId, opts).expect(200);
    const replay = await pay(ctx.app, body.reservationId, opts).expect(200);
    expect(replay.headers['idempotent-replay']).toBe('true');
    expect(replay.body).toEqual(first.body);
    expect((await saleDoc()).soldCount).toBe(1);
  });

  test('retry WITHOUT the same key still creates one order (unique index per reservation)', async () => {
    await createSale();
    const { body } = await reserve('u1');
    const a = await pay(ctx.app, body.reservationId, { paymentRef: 'pay_1' }).expect(200);
    const b = await pay(ctx.app, body.reservationId, { paymentRef: 'pay_1' }).expect(200);
    expect(b.body.orderId).toBe(a.body.orderId);
    expect(await orders().countDocuments()).toBe(1);
    expect((await saleDoc()).soldCount).toBe(1);
  });

  test('crash between Redis and MongoDB: the retry finishes the job', async () => {
    await createSale();
    const { body } = await reserve('u1');
    const k = saleKeys(SALE);
    // Simulate: confirm.lua ran, then the server died before writing MongoDB.
    await ctx.redis.confirmUnit(k.holds, k.holdIds, k.buyers, k.seq, 'u1', body.reservationId);

    const res = await pay(ctx.app, body.reservationId).expect(200);
    expect(res.body.status).toBe('CONFIRMED');
    expect((await saleDoc()).soldCount).toBe(1);
    expect(await orders().countDocuments({ status: 'CONFIRMED' })).toBe(1);
  });

  test('same key with a different body: 422', async () => {
    await createSale();
    const { body } = await reserve('u1');
    await pay(ctx.app, body.reservationId, { idempotencyKey: 'key-1', paymentRef: 'a' });
    const res = await pay(ctx.app, body.reservationId, { idempotencyKey: 'key-1', paymentRef: 'b' });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  test('missing Idempotency-Key: 400', async () => {
    await createSale();
    const { body } = await reserve('u1');
    const res = await pay(ctx.app, body.reservationId, { idempotencyKey: null });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });
});

describe('security and validation', () => {
  test('401 without a signature, or with a forged one', async () => {
    await createSale();
    const { body } = await reserve('u1');
    const payload = { reservationId: body.reservationId, paymentRef: 'p', amount: 1_000_000 };
    expect((await gatewayCall(ctx.app, 'confirm', payload, { signature: '' })).status).toBe(401);
    expect((await gatewayCall(ctx.app, 'confirm', payload, { signature: 'a'.repeat(64) })).status).toBe(401);
    expect((await me('u1')).body.status).toBe('RESERVED'); // nothing changed
  });

  test('[audit] replay protection: a callback older than 5 minutes is rejected (401 SIGNATURE_EXPIRED)', async () => {
    await createSale();
    const { body } = await reserve('u1');
    const old = Math.floor(Date.now() / 1000) - 301;
    const res = await pay(ctx.app, body.reservationId, { timestamp: old }); // correctly signed, but stale
    expect([res.status, res.body.error.code]).toEqual([401, 'SIGNATURE_EXPIRED']);
    expect((await me('u1')).body.status).toBe('RESERVED');
  });

  test('[audit] the timestamp is covered by the signature: changing it breaks the signature', async () => {
    await createSale();
    const { body } = await reserve('u1');
    const payload = { reservationId: body.reservationId, paymentRef: 'p', amount: 1_000_000 };
    const now = Math.floor(Date.now() / 1000);
    const { sign } = require('../src/payments/signature');
    const signedForOtherTime = sign(require('../src/config').paymentWebhookSecret, String(now - 100), JSON.stringify(payload));
    const res = await gatewayCall(ctx.app, 'confirm', payload, { timestamp: now, signature: signedForOtherTime });
    expect([res.status, res.body.error.code]).toEqual([401, 'INVALID_SIGNATURE']);
  });

  test('wrong amount: 400 AMOUNT_MISMATCH and the hold is kept', async () => {
    await createSale();
    const { body } = await reserve('u1');
    const res = await pay(ctx.app, body.reservationId, { amount: 100 });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('AMOUNT_MISMATCH');
    expect((await me('u1')).body.status).toBe('RESERVED');
  });

  test('unknown reservation: 404', async () => {
    expect((await pay(ctx.app, 'nope')).status).toBe(404);
  });
});

describe('payment arrives too late', () => {
  test('hold expired (not yet swept): 410, refund order, unit goes to waitlist #1 at once', async () => {
    await createSale({ totalStock: 1, holdTtlSec: 1 });
    const { body } = await reserve('u1');
    await reserve('u2');
    await sleep(1100);

    const res = await pay(ctx.app, body.reservationId).expect(410);
    expect(res.body.error.code).toBe('RESERVATION_EXPIRED');
    expect(res.body.error.details.refund).toBe(true);

    expect(await orders().findOne({ reservationId: body.reservationId })).toMatchObject({ status: 'REFUND_REQUIRED' });
    expect((await saleDoc()).soldCount).toBe(0);
    expect((await me('u2')).body.status).toBe('RESERVED');
    await expectInvariant(ctx.redis, SALE);
  });

  test('hold already released by the sweeper: 410 and refund', async () => {
    await createSale({ holdTtlSec: 1 });
    const { body } = await reserve('u1');
    await sleep(1100);
    await ctx.services.expiryWorker.sweepSale(SALE);
    const res = await pay(ctx.app, body.reservationId).expect(410);
    expect(res.body.error.code).toBe('RESERVATION_EXPIRED');
    expect((await saleDoc()).soldCount).toBe(0);
  });
});

describe('payment fails', () => {
  test('unit released to waitlist #1; MongoDB says PAYMENT_FAILED; repeat is a no-op', async () => {
    await createSale({ totalStock: 1 });
    const { body } = await reserve('u1');
    await reserve('u2');

    const res = await payFail(ctx.app, body.reservationId).expect(200);
    expect(res.body).toEqual({ status: 'PAYMENT_FAILED', released: true, promotedUserId: 'u2' });
    expect((await me('u1')).body.status).toBe('PAYMENT_FAILED');
    expect((await me('u2')).body.status).toBe('RESERVED');

    const again = await payFail(ctx.app, body.reservationId).expect(200);
    expect(again.body.released).toBe(false);
    await expectInvariant(ctx.redis, SALE);
  });

  test('a failure callback after a successful payment is refused (409 ALREADY_PAID)', async () => {
    await createSale();
    const { body } = await reserve('u1');
    await pay(ctx.app, body.reservationId).expect(200);
    const res = await payFail(ctx.app, body.reservationId);
    expect([res.status, res.body.error.code]).toEqual([409, 'ALREADY_PAID']);
  });

  test('[audit] a failure callback after a REFUNDED payment says REFUND_REQUIRED, not ALREADY_PAID', async () => {
    await createSale({ holdTtlSec: 1 });
    const { body } = await reserve('u1');
    await sleep(1100);
    await pay(ctx.app, body.reservationId).expect(410); // too late: refund order recorded

    const res = await payFail(ctx.app, body.reservationId);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'REFUND_REQUIRED', details: { refund: true, reason: 'EXPIRED' } });
    expect(res.body.error.message).not.toMatch(/already has a payment recorded/);
  });
});

describe('[audit] double charges and missing records', () => {
  test('a SECOND payment (different paymentRef) for a paid reservation: 409 DUPLICATE_PAYMENT, refund', async () => {
    await createSale();
    const { body } = await reserve('u1');
    await pay(ctx.app, body.reservationId, { paymentRef: 'pay_A' }).expect(200);
    const res = await pay(ctx.app, body.reservationId, { paymentRef: 'pay_B' });
    expect([res.status, res.body.error?.code, res.body.error?.details?.refund]).toEqual([409, 'DUPLICATE_PAYMENT', true]);
    expect((await saleDoc()).soldCount).toBe(1);
  });

  test('two DIFFERENT payments racing for one reservation: one confirms, the other is refunded', async () => {
    await createSale();
    const { body } = await reserve('u1');
    const results = await Promise.all([
      pay(ctx.app, body.reservationId, { paymentRef: 'pay_A' }),
      pay(ctx.app, body.reservationId, { paymentRef: 'pay_B' }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await saleDoc()).soldCount).toBe(1);
    expect(await orders().countDocuments()).toBe(1);
  });

  test('sale record missing in MongoDB: 404 SALE_NOT_FOUND, not a 500 crash', async () => {
    await createSale();
    const { body } = await reserve('u1');
    await ctx.db.collection('sales').deleteOne({ _id: SALE });
    const res = await pay(ctx.app, body.reservationId);
    expect([res.status, res.body.error?.code]).toEqual([404, 'SALE_NOT_FOUND']);
  });
});

describe('defence in depth: the MongoDB sold-count guard', () => {
  test('even if Redis wrongly allowed an 11th sale, MongoDB refuses it', async () => {
    await createSale({ totalStock: 1 });
    const { body } = await reserve('u1');
    // Pretend Redis lost data and handed out a unit that MongoDB already counts as sold.
    await ctx.db.collection('sales').updateOne({ _id: SALE }, { $set: { soldCount: 1 } });

    const res = await pay(ctx.app, body.reservationId);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('SOLD_COUNT_GUARD');
    expect((await saleDoc()).soldCount).toBe(1); // still 1, never 2
    expect(await orders().findOne({ reservationId: body.reservationId })).toMatchObject({ status: 'REFUND_REQUIRED' });
    // [audit] the refunded customer is not left marked as a buyer in Redis (they could never retry).
    expect(await ctx.redis.hexists(saleKeys(SALE).buyers, 'u1')).toBe(0);
  });

  test('[audit] the guarded reservation is closed at once as REFUND_REQUIRED (not left RESERVED for the reconciler)', async () => {
    await createSale({ totalStock: 1 });
    const { body } = await reserve('u1');
    await ctx.db.collection('sales').updateOne({ _id: SALE }, { $set: { soldCount: 1 } });
    await pay(ctx.app, body.reservationId).expect(409);

    const order = await orders().findOne({ reservationId: body.reservationId });
    const resv = await ctx.db.collection('reservations').findOne({ reservationId: body.reservationId });
    expect(resv).toMatchObject({ status: 'REFUND_REQUIRED', orderId: order._id });
    expect(resv.expiresAt).toBeUndefined();
    expect((await me('u1')).body).toEqual({ status: 'REFUND_REQUIRED', reservationId: body.reservationId, orderId: order._id });

    // And a later failure callback for it is answered accurately.
    const res = await payFail(ctx.app, body.reservationId);
    expect([res.status, res.body.error.code, res.body.error.details.reason]).toEqual([409, 'REFUND_REQUIRED', 'SOLD_COUNT_GUARD']);
  });
});
