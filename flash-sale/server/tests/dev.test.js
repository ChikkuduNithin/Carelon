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

test('pay-all pays every open cart in one request; a second call finds nothing to pay', async () => {
  await reset({ startInSec: 0, totalStock: 5 }).expect(201);
  await Promise.all(['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7'].map((u) => reserve(u)));
  const res = await request(ctx.app).post(`/api/dev/sales/${SALE}/pay-all`).expect(200);
  expect(res.body).toEqual({ carts: 5, paid: 5, notPaid: 0 });
  expect(await ctx.db.collection('orders').countDocuments()).toBe(5);
  const board = (await request(ctx.app).get(`/api/dev/sales/${SALE}/board`)).body;
  expect(board.buyers).toHaveLength(5);
  expect(board.held).toHaveLength(0);
  expect(board.waitlist).toHaveLength(2);
  const again = await request(ctx.app).post(`/api/dev/sales/${SALE}/pay-all`).expect(200);
  expect(again.body).toEqual({ carts: 0, paid: 0, notPaid: 0 });
});

test('pay-all on an unknown sale is 404', async () => {
  await request(ctx.app).post('/api/dev/sales/nope/pay-all').expect(404);
});
