/**
 * Failure modes: Redis down, MongoDB down, partial writes, Redis state loss.
 * Several tests here are REGRESSION tests for bugs found in the audit.
 */
const request = require('supertest');
const { createApp } = require('../src/app');
const { createRedis } = require('../src/db/redis');
const { createExpiryWorker } = require('../src/services/expiryWorker');
const { createReconciler } = require('../src/services/reconciler');
const { createReservationService } = require('../src/services/reservationService');
const { createTestContext, saleBody } = require('./helpers/testContext');
const { expectInvariant, readInventory } = require('./helpers/invariant');
const { saleKeys } = require('../src/redis/keys');

const SALE = 'diwali-test';
const k = saleKeys(SALE);
let ctx;
beforeAll(async () => {
  ctx = await createTestContext();
});
beforeEach(() => ctx.reset());
afterAll(() => ctx.close());

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quiet = { log() {}, error() {} };
const createSale = (o, app = ctx.app) =>
  request(app).post('/api/admin/sales').set('X-Admin-Key', ctx.adminKey).send(saleBody(o));
const reserve = (u, app = ctx.app) => request(app).post(`/api/sales/${SALE}/reserve`).set('Authorization', `Bearer ${u}`);
const me = (u) => request(ctx.app).get(`/api/sales/${SALE}/reservations/me`).set('Authorization', `Bearer ${u}`);
const doc = (u) => ctx.db.collection('reservations').findOne({ userId: u });

/** A db whose `reservations` writes fail, like MongoDB going down mid-request. */
function dbWithBrokenReservations() {
  return {
    collection: (name) =>
      name === 'reservations'
        ? { updateOne: async () => Promise.reject(new Error('simulated MongoDB outage')) }
        : ctx.db.collection(name),
  };
}

describe('Redis down: fail closed', () => {
  test('reserve, sale page and status all return 503 STORE_UNAVAILABLE; nothing reaches MongoDB', async () => {
    await createSale().expect(201);
    const deadRedis = createRedis('redis://127.0.0.1:6399/0');
    const app = createApp({ redis: deadRedis, db: ctx.db });

    const res = await reserve('u1', app);
    expect([res.status, res.body.error.code]).toEqual([503, 'STORE_UNAVAILABLE']);
    expect((await request(app).get(`/api/sales/${SALE}`)).status).toBe(503);
    expect((await request(app).get(`/api/sales/${SALE}/reservations/me`).set('Authorization', 'Bearer u1')).status).toBe(503);
    expect(await ctx.db.collection('reservations').countDocuments()).toBe(0);
    deadRedis.disconnect();
  });
});

describe('MongoDB write fails after Redis decided: compensation', () => {
  test('a reserved unit is given back; 503 DB_UNAVAILABLE', async () => {
    await createSale().expect(201);
    const svc = createReservationService({ db: dbWithBrokenReservations(), redis: ctx.redis, logger: quiet });
    await expect(svc.reserve(SALE, 'u1')).rejects.toMatchObject({ status: 503, code: 'DB_UNAVAILABLE' });
    expect(await expectInvariant(ctx.redis, SALE)).toMatchObject({ stock: 10, holds: 0 });
  });

  test('a waitlisted customer is taken off the waitlist; 503', async () => {
    await createSale({ totalStock: 1 }).expect(201);
    await reserve('u1').expect(201);
    const svc = createReservationService({ db: dbWithBrokenReservations(), redis: ctx.redis, logger: quiet });
    await expect(svc.reserve(SALE, 'u2')).rejects.toMatchObject({ status: 503 });
    expect((await readInventory(ctx.redis, SALE)).waitlist).toBe(0);
  });
});

describe('[audit] sale creation rollback', () => {
  test('Redis applied the sale but the reply was lost: BOTH stores are rolled back', async () => {
    // A Redis client whose MULTI succeeds on the server, then the connection drops before the reply.
    const replyLost = new Proxy(ctx.redis, {
      get(target, prop) {
        if (prop === 'multi') {
          return () => {
            const m = target.multi();
            const exec = m.exec.bind(m);
            m.exec = async () => {
              await exec();
              throw new Error('connection reset after write');
            };
            return m;
          };
        }
        const v = target[prop];
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const app = createApp({ redis: replyLost, db: ctx.db });

    expect((await createSale({}, app)).status).toBe(503);
    expect(await ctx.db.collection('sales').countDocuments()).toBe(0);
    expect(await ctx.redis.exists(k.meta, k.stock)).toBe(0); // no orphan "live" sale in Redis
  });
});

describe('[audit] Redis lost part of a sale (eviction, partial AOF loss)', () => {
  test('meta gone but MongoDB has the sale: 503 SALE_STATE_UNAVAILABLE, not 404', async () => {
    await createSale().expect(201);
    await ctx.redis.del(k.meta);
    for (const res of [await request(ctx.app).get(`/api/sales/${SALE}`), await reserve('u1'), await me('u1')]) {
      expect([res.status, res.body.error.code]).toEqual([503, 'SALE_STATE_UNAVAILABLE']);
    }
  });

  test('stock key gone: 503, not "sold out" and not a silent waitlist', async () => {
    await createSale().expect(201);
    await ctx.redis.del(k.stock);
    const sale = await request(ctx.app).get(`/api/sales/${SALE}`);
    expect([sale.status, sale.body.error?.code]).toEqual([503, 'SALE_STATE_UNAVAILABLE']);
    const res = await reserve('u1');
    expect([res.status, res.body.error?.code]).toEqual([503, 'SALE_STATE_UNAVAILABLE']);
    expect(await ctx.redis.zcard(k.waitlist)).toBe(0);
  });

  test('cancel while state is missing: 503, not a 500 Lua error', async () => {
    await createSale().expect(201);
    const { body } = await reserve('u1').expect(201);
    await ctx.redis.del(k.stock);
    const res = await request(ctx.app).delete(`/api/reservations/${body.reservationId}`).set('Authorization', 'Bearer u1');
    expect([res.status, res.body.error?.code]).toEqual([503, 'SALE_STATE_UNAVAILABLE']);
  });

  test('truly unknown sale is still 404', async () => {
    expect((await request(ctx.app).get('/api/sales/nope')).status).toBe(404);
    expect((await request(ctx.app).post('/api/sales/nope/reserve').set('Authorization', 'Bearer u1')).status).toBe(404);
  });

  test('the reconciler rebuilds a sale whose Redis state is incomplete', async () => {
    await createSale().expect(201);
    for (const u of ['u1', 'u2', 'u3']) await reserve(u).expect(201);
    await ctx.redis.del(k.stock);

    const r = createReconciler({ db: ctx.db, redis: ctx.redis, ensureRedisState: ctx.services.saleService.ensureRedisState, graceMs: 0, logger: quiet });
    expect((await r.reconcileSale(SALE)).rebuilt).toBe(true);
    expect(await expectInvariant(ctx.redis, SALE)).toMatchObject({ stock: 7, holds: 3 });
  });

  test('Redis lost recent seq increments: boot raises the seq floor so MongoDB keeps accepting writes', async () => {
    await createSale().expect(201);
    const { body } = await reserve('u1').expect(201);
    // Simulate: MongoDB has seen seq 40, but Redis came back from AOF with seq 0.
    await ctx.db.collection('reservations').updateOne({ userId: 'u1' }, { $set: { lastSeq: 40 } });
    await ctx.redis.set(k.seq, 0);

    await ctx.services.saleService.syncAllToRedis(); // server boot
    await request(ctx.app).delete(`/api/reservations/${body.reservationId}`).set('Authorization', 'Bearer u1').expect(200);
    expect((await doc('u1')).status).toBe('CANCELLED'); // would stay RESERVED if seq 1 < 40 were ignored
  });
});

describe('[audit] expiry sweeper resilience', () => {
  test('keeps releasing expired holds while MongoDB is down (Redis-only work)', async () => {
    await createSale({ totalStock: 1, holdTtlSec: 1 }).expect(201);
    await reserve('u1').expect(201);
    await reserve('w1').expect(202);

    let mongoDown = false;
    const flakyDb = {
      collection: (name) =>
        name === 'sales' && mongoDown
          ? { find: () => ({ toArray: async () => { throw new Error('MongoDB down'); } }) }
          : ctx.db.collection(name),
    };
    const worker = createExpiryWorker({ db: flakyDb, redis: ctx.redis, reservationService: ctx.services.reservationService, logger: quiet });
    await worker.sweepAll(); // learns the sale list while MongoDB is up
    mongoDown = true;
    await sleep(1100);

    await expect(worker.sweepAll()).resolves.toEqual({ released: 1, promoted: 1 });
    expect(await ctx.redis.hget(k.holdIds, 'w1')).toBeTruthy();
  });

  test('corrupted holds (no reservation id) cannot trap the sweeper in an endless loop', async () => {
    await createSale().expect(201);
    const past = Date.now() - 1000;
    const args = [];
    for (let i = 0; i < 150; i += 1) args.push(past, `orphan${i}`);
    await ctx.redis.zadd(k.holds, ...args);

    const timeout = sleep(3000).then(() => 'TIMED OUT');
    const result = await Promise.race([ctx.services.expiryWorker.sweepSale(SALE), timeout]);
    expect(result).toEqual({ released: 0, promoted: 0 });
  });
});
