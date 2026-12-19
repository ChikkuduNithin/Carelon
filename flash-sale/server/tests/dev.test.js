const request = require('supertest');
const config = require('../src/config');
const { createApp } = require('../src/app');
const { createTestContext } = require('./helpers/testContext');

const SALE = 'diwali-2026-phone';
let ctx;
beforeAll(async () => {
  ctx = await createTestContext();
});
beforeEach(() => ctx.reset());
afterAll(() => ctx.close());

const reset = (body = { startInSec: 0 }) => request(ctx.app).post(`/api/dev/sales/${SALE}/reset`).send(body);
const reserve = (u) => request(ctx.app).post(`/api/sales/${SALE}/reserve`).set('Authorization', `Bearer ${u}`);
const devPay = (u, reservationId, outcome) =>
  request(ctx.app).post('/api/dev/pay').set('Authorization', `Bearer ${u}`).send({ reservationId, outcome });

test('reset creates a fresh sale and wipes old carts', async () => {
  await reset().expect(201);
  await reserve('u1').expect(201);
  const res = await reset({ startInSec: 30, holdTtlSec: 20 }).expect(201);
  expect(res.body).toMatchObject({ status: 'UPCOMING', availableStock: 10, holdTtlSec: 20 });
  expect(await ctx.db.collection('reservations').countDocuments()).toBe(0);
});

test('board shows who holds, who paid and who waits', async () => {
  await reset({ startInSec: 0, totalStock: 2 }).expect(201);
  const { body: u1 } = await reserve('u1');
  await reserve('u2');
  await reserve('u3');
  await devPay('u1', u1.reservationId, 'success').expect(200);

  const res = await request(ctx.app).get(`/api/dev/sales/${SALE}/board`).expect(200);
  expect(res.body).toMatchObject({ stock: 0, buyers: ['u1'], waitlist: ['u3'] });
  expect(res.body.held.map((h) => h.userId)).toEqual(['u2']);
});

test('dev pay runs the real payment flow: fail releases the unit to the next in line', async () => {
  await reset({ startInSec: 0, totalStock: 1 }).expect(201);
  const { body } = await reserve('u1');
  await reserve('u2');
  const res = await devPay('u1', body.reservationId, 'fail').expect(200);
  expect(res.body).toEqual({ status: 'PAYMENT_FAILED', released: true, promotedUserId: 'u2' });
});

test("dev pay refuses someone else's reservation", async () => {
  await reset().expect(201);
  const { body } = await reserve('u1');
  expect((await devPay('u2', body.reservationId, 'success')).status).toBe(403);
});

test('dev routes do not exist in production', async () => {
  const prodApp = createApp({ redis: ctx.redis, db: ctx.db, config: { ...config, enableDevRoutes: false } });
  expect((await request(prodApp).post(`/api/dev/sales/${SALE}/reset`).send({})).status).toBe(404);
  expect((await request(prodApp).post('/api/dev/pay').send({})).status).toBe(404);
});
