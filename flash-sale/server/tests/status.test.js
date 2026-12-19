const request = require('supertest');
const { createTestContext, saleBody } = require('./helpers/testContext');
const { saleKeys } = require('../src/redis/keys');

const SALE = 'diwali-test';
let ctx;
beforeAll(async () => {
  ctx = await createTestContext();
});
beforeEach(() => ctx.reset());
afterAll(() => ctx.close());

const createSale = (o) =>
  request(ctx.app).post('/api/admin/sales').set('X-Admin-Key', ctx.adminKey).send(saleBody(o)).expect(201);
const reserve = (u) => request(ctx.app).post(`/api/sales/${SALE}/reserve`).set('Authorization', `Bearer ${u}`);
const me = (u) => request(ctx.app).get(`/api/sales/${SALE}/reservations/me`).set('Authorization', `Bearer ${u}`);
const k = saleKeys(SALE);

test('RESERVED: reservation id, expiry and seconds left', async () => {
  await createSale();
  const { body: held } = await reserve('u1').expect(201);
  const res = await me('u1').expect(200);
  expect(res.body).toMatchObject({ status: 'RESERVED', reservationId: held.reservationId, expiresAt: held.expiresAt });
  expect(res.body.secondsLeft).toBeGreaterThan(590);
  expect(res.body.secondsLeft).toBeLessThanOrEqual(600);
});

test('WAITLISTED: positions in arrival order', async () => {
  await createSale({ totalStock: 1 });
  await reserve('u1');
  await reserve('u2');
  await reserve('u3');
  expect((await me('u2')).body).toEqual({ status: 'WAITLISTED', position: 1 });
  expect((await me('u3')).body).toEqual({ status: 'WAITLISTED', position: 2 });
});

test('polling sees a promotion: WAITLISTED -> RESERVED when a unit is released', async () => {
  await createSale({ totalStock: 1 });
  const { body: u1 } = await reserve('u1');
  await reserve('u2');
  expect((await me('u2')).body.status).toBe('WAITLISTED');

  await ctx.services.reservationService.releaseHold(SALE, 'u1', u1.reservationId);

  const res = await me('u2');
  expect(res.body.status).toBe('RESERVED');
  expect(res.body.secondsLeft).toBeGreaterThan(590);
});

test('a hold past its expiry is reported EXPIRED even before the sweeper runs', async () => {
  await createSale();
  await reserve('u1');
  await ctx.redis.zadd(k.holds, Date.now() - 1000, 'u1'); // pretend 10 minutes passed
  expect((await me('u1')).body.status).toBe('EXPIRED');
});

test('CONFIRMED for a customer who paid', async () => {
  await createSale();
  const { body } = await reserve('u1');
  // Simulate what payment (F5) does.
  await ctx.redis.multi().zrem(k.holds, 'u1').hdel(k.holdIds, 'u1').hset(k.buyers, 'u1', body.reservationId).exec();
  await ctx.db.collection('reservations').updateOne({ userId: 'u1' }, { $set: { status: 'CONFIRMED', orderId: 'o-1' } });
  expect((await me('u1')).body).toEqual({ status: 'CONFIRMED', reservationId: body.reservationId, orderId: 'o-1' });
});

test('final MongoDB states are reported (e.g. PAYMENT_FAILED)', async () => {
  await createSale();
  const { body } = await reserve('u1');
  await ctx.services.reservationService.releaseHold(SALE, 'u1', body.reservationId);
  await ctx.db.collection('reservations').updateOne({ userId: 'u1' }, { $set: { status: 'PAYMENT_FAILED' } });
  expect((await me('u1')).body).toEqual({ status: 'PAYMENT_FAILED', reservationId: body.reservationId });
});

test('RELEASED when Redis no longer holds anything but MongoDB has not caught up', async () => {
  await createSale();
  const { body } = await reserve('u1');
  await ctx.services.reservationService.releaseHold(SALE, 'u1', body.reservationId); // Mongo still says RESERVED
  expect((await me('u1')).body).toEqual({ status: 'RELEASED' });
});

test('404 NO_RESERVATION for a customer who never clicked', async () => {
  await createSale();
  const res = await me('stranger').expect(404);
  expect(res.body.error.code).toBe('NO_RESERVATION');
});

test('404 SALE_NOT_FOUND and 401 without auth', async () => {
  expect((await request(ctx.app).get('/api/sales/nope/reservations/me').set('Authorization', 'Bearer u1')).status).toBe(404);
  expect((await request(ctx.app).get(`/api/sales/${SALE}/reservations/me`)).status).toBe(401);
});
