/** Add to cart: duplicates, sale window, limits, auth, ordering of MongoDB writes. */
const request = require('supertest');
const { createTestContext, saleBody } = require('./helpers/testContext');
const { readInventory } = require('./helpers/invariant');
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
const users = (n) => Array.from({ length: n }, (_, i) => `u${i + 1}`);
const reservations = () => ctx.db.collection('reservations');

describe('duplicate clicks', () => {
  test('a waitlisted customer clicking again keeps their place', async () => {
    await createSale({ totalStock: 1 });
    await reserve('u1').expect(201);
    await reserve('u2').expect(202);
    await reserve('u3').expect(202);
    expect((await reserve('u2').expect(202)).body).toEqual({ status: 'WAITLISTED', position: 1 });
    expect((await readInventory(ctx.redis, SALE)).waitlist).toBe(2);
  });

  test('[audit] clicking again with an expired, not-yet-swept hold: 409 HOLD_EXPIRED, not a dead hold', async () => {
    await createSale();
    await reserve('u1').expect(201);
    await ctx.redis.zadd(k.holds, Date.now() - 1000, 'u1');
    const res = await reserve('u1');
    expect([res.status, res.body.error?.code]).toEqual([409, 'HOLD_EXPIRED']);
  });
});

describe('sale window and limits', () => {
  test('403 before the start, and nothing is reserved or queued', async () => {
    await createSale({ startInSec: 3600 });
    const res = await reserve('u1').expect(403);
    expect(res.body.error.code).toBe('SALE_NOT_STARTED');
    expect(res.body.error.details.startAt).toBeDefined();
    expect(await readInventory(ctx.redis, SALE)).toMatchObject({ stock: 10, holds: 0, waitlist: 0 });
    expect(await reservations().countDocuments()).toBe(0);
  });

  test('410 after the sale ended', async () => {
    await createSale({ startInSec: -7200, durationSec: 3600 });
    expect((await reserve('u1').expect(410)).body.error.code).toBe('SALE_ENDED');
  });

  test('409 SOLD_OUT when stock is gone and the waitlist is full', async () => {
    await createSale({ totalStock: 1, maxWaitlist: 2 });
    const statuses = [];
    for (const u of users(5)) statuses.push((await reserve(u)).status);
    expect(statuses).toEqual([201, 202, 202, 409, 409]);
  });

  test('409 ALREADY_PURCHASED for a customer who already bought', async () => {
    await createSale();
    await ctx.redis.hset(k.buyers, 'u1', 'some-paid-reservation');
    expect((await reserve('u1').expect(409)).body.error.code).toBe('ALREADY_PURCHASED');
  });

  test('404 for an unknown sale', async () => {
    expect((await request(ctx.app).post('/api/sales/nope/reserve').set('Authorization', 'Bearer u1')).status).toBe(404);
  });
});

describe('auth (dev stub)', () => {
  test('401 without a bearer token, or with a malformed user id', async () => {
    await createSale();
    expect((await request(ctx.app).post(`/api/sales/${SALE}/reserve`)).status).toBe(401);
    expect((await request(ctx.app).post(`/api/sales/${SALE}/reserve`).set('Authorization', 'Bearer bad user!')).status).toBe(401);
  });
});

describe('MongoDB ignores out-of-order (stale) writes', () => {
  test('an older WAITLISTED write cannot overwrite a newer RESERVED state', async () => {
    const { createReservationRepo } = require('../src/repositories/reservationRepo');
    const repo = createReservationRepo(ctx.db);
    expect(await repo.markReserved(SALE, 'u1', 7, { reservationId: 'r-7', expiresAt: new Date() })).toBe(true);
    expect(await repo.markWaitlisted(SALE, 'u1', 3)).toBe(false);
    expect(await repo.findBySaleAndUser(SALE, 'u1')).toMatchObject({ status: 'RESERVED', reservationId: 'r-7', lastSeq: 7 });
  });
});
