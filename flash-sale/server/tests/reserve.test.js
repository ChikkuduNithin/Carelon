const request = require('supertest');
const { createTestContext, saleBody } = require('./helpers/testContext');
const { expectInvariant, readInventory } = require('./helpers/invariant');
const { saleKeys } = require('../src/redis/keys');
const { createApp } = require('../src/app');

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

const createSale = (overrides) =>
  request(server).post('/api/admin/sales').set('X-Admin-Key', ctx.adminKey).send(saleBody(overrides)).expect(201);

const reserve = (userId, app = server) =>
  request(app).post(`/api/sales/${SALE}/reserve`).set('Authorization', `Bearer ${userId}`);

const users = (n, prefix = 'u') => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);
const reservations = () => ctx.db.collection('reservations');

describe('THE USE CASE: 20 customers click at exactly the same time, 10 phones', () => {
  test('exactly 10 get the phone, exactly 10 are waitlisted at positions 1..10', async () => {
    await createSale();

    const responses = await Promise.all(users(20).map((u) => reserve(u)));

    const reserved = responses.filter((r) => r.status === 201);
    const waitlisted = responses.filter((r) => r.status === 202);
    expect(reserved).toHaveLength(10);
    expect(waitlisted).toHaveLength(10);

    // 10 different reservation ids: no unit was handed out twice.
    expect(new Set(reserved.map((r) => r.body.reservationId)).size).toBe(10);
    // Waitlist positions are exactly 1..10, no gaps, no duplicates.
    expect(waitlisted.map((r) => r.body.position).sort((a, b) => a - b)).toEqual(users(10).map((_, i) => i + 1));
    // Each hold lasts 10 minutes.
    const ttl = new Date(reserved[0].body.expiresAt) - Date.now();
    expect(ttl).toBeGreaterThan(590_000);
    expect(ttl).toBeLessThanOrEqual(600_000);

    const inv = await expectInvariant(ctx.redis, SALE);
    expect(inv).toMatchObject({ stock: 0, holds: 10, waitlist: 10, buyers: 0 });

    // MongoDB recorded the same decisions.
    expect(await reservations().countDocuments({ saleId: SALE, status: 'RESERVED' })).toBe(10);
    expect(await reservations().countDocuments({ saleId: SALE, status: 'WAITLISTED' })).toBe(10);
  });

  test('FCFS by server arrival: every winner arrived before every waitlisted customer', async () => {
    await createSale();
    await Promise.all(users(20).map((u) => reserve(u)));

    const docs = await reservations().find({ saleId: SALE }).toArray();
    const winnerSeqs = docs.filter((d) => d.status === 'RESERVED').map((d) => d.lastSeq);
    const waitSeqs = docs.filter((d) => d.status === 'WAITLISTED').map((d) => d.waitlistSeq);
    expect(Math.max(...winnerSeqs)).toBeLessThan(Math.min(...waitSeqs));
    // Arrival numbers are exactly 1..20: a strict total order, no ties.
    expect([...winnerSeqs, ...waitSeqs].sort((a, b) => a - b)).toEqual(users(20).map((_, i) => i + 1));
  });
});

describe('scale', () => {
  test('1,000 simultaneous customers through the service: still exactly 10 phones', async () => {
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
    const responses = await Promise.all(users(200).map((u) => reserve(u)));
    expect(responses.filter((r) => r.status === 201)).toHaveLength(10);
    expect(responses.filter((r) => r.status === 202)).toHaveLength(190);
    await expectInvariant(ctx.redis, SALE);
  });
});

describe('duplicate clicks', () => {
  test('same customer clicks 50 times at once: ONE unit, same reservation every time', async () => {
    await createSale();
    const responses = await Promise.all(Array.from({ length: 50 }, () => reserve('u1')));

    expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
    expect(responses.filter((r) => r.status === 200)).toHaveLength(49);
    expect(new Set(responses.map((r) => r.body.reservationId)).size).toBe(1);

    const inv = await expectInvariant(ctx.redis, SALE);
    expect(inv).toMatchObject({ stock: 9, holds: 1 });
    expect(await reservations().countDocuments()).toBe(1);
  });

  test('a waitlisted customer clicking again keeps their place', async () => {
    await createSale({ totalStock: 1 });
    await reserve('u1').expect(201);
    await reserve('u2').expect(202);
    await reserve('u3').expect(202);

    const again = await reserve('u2').expect(202);
    expect(again.body).toEqual({ status: 'WAITLISTED', position: 1 });
    expect((await readInventory(ctx.redis, SALE)).waitlist).toBe(2);
  });
});

describe('sale window and limits', () => {
  test('403 before 12:00, and nothing is reserved or queued', async () => {
    await createSale({ startInSec: 3600 });
    const res = await reserve('u1').expect(403);
    expect(res.body.error.code).toBe('SALE_NOT_STARTED');
    expect(res.body.error.details.startAt).toBeDefined();
    expect(await readInventory(ctx.redis, SALE)).toMatchObject({ stock: 10, holds: 0, waitlist: 0 });
    expect(await reservations().countDocuments()).toBe(0);
  });

  test('410 after the sale ended', async () => {
    await createSale({ startInSec: -7200, durationSec: 3600 });
    const res = await reserve('u1').expect(410);
    expect(res.body.error.code).toBe('SALE_ENDED');
  });

  test('409 SOLD_OUT when stock is gone and the waitlist is full', async () => {
    await createSale({ totalStock: 1, maxWaitlist: 2 });
    const statuses = [];
    for (const u of users(5)) statuses.push((await reserve(u)).status);
    expect(statuses).toEqual([201, 202, 202, 409, 409]);
  });

  test('409 ALREADY_PURCHASED for a customer who already bought', async () => {
    await createSale();
    await ctx.redis.hset(saleKeys(SALE).buyers, 'u1', 'some-paid-reservation'); // real payment arrives in F5
    const res = await reserve('u1').expect(409);
    expect(res.body.error.code).toBe('ALREADY_PURCHASED');
  });

  test('404 for an unknown sale', async () => {
    const res = await request(server).post('/api/sales/nope/reserve').set('Authorization', 'Bearer u1');
    expect(res.status).toBe(404);
  });
});

describe('auth (dev stub)', () => {
  test('401 without a bearer token', async () => {
    await createSale();
    const res = await request(server).post(`/api/sales/${SALE}/reserve`);
    expect(res.status).toBe(401);
  });

  test('401 with a malformed user id', async () => {
    await createSale();
    const res = await request(server).post(`/api/sales/${SALE}/reserve`).set('Authorization', 'Bearer bad user!');
    expect(res.status).toBe(401);
  });
});

describe('failure handling', () => {
  /** A db whose `reservations` writes fail, like MongoDB going down mid-request. */
  function dbWithBrokenReservations() {
    return {
      collection: (name) =>
        name === 'reservations'
          ? { updateOne: async () => Promise.reject(new Error('simulated MongoDB outage')) }
          : ctx.db.collection(name),
      command: (...a) => ctx.db.command(...a),
    };
  }
  const quietLogger = { error: () => {} };

  test('MongoDB fails after Redis reserved: the unit is given back (compensation), 503', async () => {
    await createSale();
    const { createReservationService } = require('../src/services/reservationService');
    const svc = createReservationService({ db: dbWithBrokenReservations(), redis: ctx.redis, logger: quietLogger });

    await expect(svc.reserve(SALE, 'u1')).rejects.toMatchObject({ status: 503, code: 'DB_UNAVAILABLE' });
    expect(await expectInvariant(ctx.redis, SALE)).toMatchObject({ stock: 10, holds: 0 });
  });

  test('MongoDB fails for a waitlisted customer: removed from the waitlist, 503', async () => {
    await createSale({ totalStock: 1 });
    await reserve('u1').expect(201);
    const { createReservationService } = require('../src/services/reservationService');
    const svc = createReservationService({ db: dbWithBrokenReservations(), redis: ctx.redis, logger: quietLogger });

    await expect(svc.reserve(SALE, 'u2')).rejects.toMatchObject({ status: 503 });
    expect((await readInventory(ctx.redis, SALE)).waitlist).toBe(0);
  });

  test('Redis down: 503 STORE_UNAVAILABLE (fail closed), nothing written', async () => {
    await createSale();
    const { createRedis } = require('../src/db/redis');
    const deadRedis = createRedis('redis://127.0.0.1:6399/0');
    const app = createApp({ redis: deadRedis, db: ctx.db });

    const res = await reserve('u1', app);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('STORE_UNAVAILABLE');
    expect(await reservations().countDocuments()).toBe(0);
    deadRedis.disconnect();
  });
});

describe('MongoDB ignores out-of-order (stale) writes', () => {
  test('an older WAITLISTED write cannot overwrite a newer RESERVED state', async () => {
    const { createReservationRepo } = require('../src/repositories/reservationRepo');
    const repo = createReservationRepo(ctx.db);

    // Promotion (seq 7) is recorded first; the original "waitlisted" write (seq 3) arrives late.
    expect(await repo.markReserved(SALE, 'u1', 7, { reservationId: 'r-7', expiresAt: new Date() })).toBe(true);
    expect(await repo.markWaitlisted(SALE, 'u1', 3)).toBe(false);

    const doc = await repo.findBySaleAndUser(SALE, 'u1');
    expect(doc).toMatchObject({ status: 'RESERVED', reservationId: 'r-7', lastSeq: 7 });
  });
});
