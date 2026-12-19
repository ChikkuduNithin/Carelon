/** Simultaneous customers: the use case itself, and scale. */
const request = require('supertest');
const { createTestContext, saleBody } = require('./helpers/testContext');
const { expectInvariant } = require('./helpers/invariant');

const SALE = 'diwali-test';
let ctx;
let server; // one real HTTP server, so parallel requests are truly concurrent

beforeAll(async () => {
  ctx = await createTestContext();
  server = ctx.app.listen(0);
});
beforeEach(() => ctx.reset());
afterAll(async () => {
  server.close();
  await ctx.close();
});

const createSale = (o) =>
  request(server).post('/api/admin/sales').set('X-Admin-Key', ctx.adminKey).send(saleBody(o)).expect(201);
const reserve = (u) => request(server).post(`/api/sales/${SALE}/reserve`).set('Authorization', `Bearer ${u}`);
const users = (n) => Array.from({ length: n }, (_, i) => `u${i + 1}`);
const reservations = () => ctx.db.collection('reservations');

describe('THE USE CASE: 20 customers click at the same instant, 10 phones', () => {
  test('exactly 10 x 201, 10 x 202 at positions 1..10, stock 0', async () => {
    await createSale();
    const responses = await Promise.all(users(20).map(reserve));

    const reserved = responses.filter((r) => r.status === 201);
    const waitlisted = responses.filter((r) => r.status === 202);
    expect(reserved).toHaveLength(10);
    expect(waitlisted).toHaveLength(10);
    expect(new Set(reserved.map((r) => r.body.reservationId)).size).toBe(10); // no unit handed out twice
    expect(waitlisted.map((r) => r.body.position).sort((a, b) => a - b)).toEqual(users(10).map((_, i) => i + 1));

    const ttl = new Date(reserved[0].body.expiresAt) - Date.now();
    expect(ttl).toBeGreaterThan(590_000);
    expect(ttl).toBeLessThanOrEqual(600_000);

    expect(await expectInvariant(ctx.redis, SALE)).toMatchObject({ stock: 0, holds: 10, waitlist: 10, buyers: 0 });
    expect(await reservations().countDocuments({ status: 'RESERVED' })).toBe(10);
    expect(await reservations().countDocuments({ status: 'WAITLISTED' })).toBe(10);
  });

  test('FCFS by server arrival: every winner arrived before every waitlisted customer', async () => {
    await createSale();
    await Promise.all(users(20).map(reserve));
    const docs = await reservations().find({ saleId: SALE }).toArray();
    const winnerSeqs = docs.filter((d) => d.status === 'RESERVED').map((d) => d.lastSeq);
    const waitSeqs = docs.filter((d) => d.status === 'WAITLISTED').map((d) => d.waitlistSeq);
    expect(Math.max(...winnerSeqs)).toBeLessThan(Math.min(...waitSeqs));
    expect([...winnerSeqs, ...waitSeqs].sort((a, b) => a - b)).toEqual(users(20).map((_, i) => i + 1));
  });
});

describe('scale', () => {
  test('1,000 distinct customers at once: exactly 10 phones', async () => {
    await createSale({ maxWaitlist: 5000 });
    const { reservationService } = ctx.services;
    const results = await Promise.all(users(1000).map((u) => reservationService.reserve(SALE, u)));
    expect(results.filter((r) => r.body.status === 'RESERVED')).toHaveLength(10);
    expect(results.filter((r) => r.body.status === 'WAITLISTED')).toHaveLength(990);
    await expectInvariant(ctx.redis, SALE);
    expect(await reservations().countDocuments({ status: 'RESERVED' })).toBe(10);
  });

  test('200 simultaneous HTTP requests: exactly 10 reserved', async () => {
    await createSale();
    const responses = await Promise.all(users(200).map(reserve));
    expect(responses.filter((r) => r.status === 201)).toHaveLength(10);
    expect(responses.filter((r) => r.status === 202)).toHaveLength(190);
    await expectInvariant(ctx.redis, SALE);
  });

  test('same customer x50 at once: ONE unit, the same reservation every time', async () => {
    await createSale();
    const responses = await Promise.all(Array.from({ length: 50 }, () => reserve('u1')));
    expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
    expect(responses.filter((r) => r.status === 200)).toHaveLength(49);
    expect(new Set(responses.map((r) => r.body.reservationId)).size).toBe(1);
    expect(await expectInvariant(ctx.redis, SALE)).toMatchObject({ stock: 9, holds: 1 });
    expect(await reservations().countDocuments()).toBe(1);
  });
});
