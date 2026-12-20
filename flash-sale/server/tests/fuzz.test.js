/**
 * Randomized stress test ("fuzz"). Thousands of random operations (reserve,
 * pay, payment failure, cancel, expiry, duplicate payments, forged releases)
 * run in CONCURRENT rounds. After every round the system must still satisfy
 * every invariant. The random generator is seeded, so a failure is replayable.
 */
const { createTestContext, saleBody } = require('./helpers/testContext');
const { expectInvariant } = require('./helpers/invariant');
const { createSaleSchema } = require('../src/services/saleService');
const { createReconciler } = require('../src/services/reconciler');
const { saleKeys } = require('../src/redis/keys');

const SALE = 'diwali-test';
const k = saleKeys(SALE);
const TOTAL = 10;
const CUSTOMERS = 40;
const ROUNDS = 100;
const OPS_PER_ROUND = 20; // 2,000 operations in total, 20 at a time
const SEED = Number(process.env.FUZZ_SEED || 20261219);

/** Small seeded PRNG (mulberry32): same seed -> same sequence of operations. */
function rng(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let ctx;
beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(() => ctx.close());

test(`fuzz: ${ROUNDS * OPS_PER_ROUND} random concurrent operations never break an invariant (seed ${SEED})`, async () => {
  await ctx.reset();
  await ctx.services.saleService.createSale(createSaleSchema.parse(saleBody({ totalStock: TOTAL, maxWaitlist: 15 })));
  const { reservationService, paymentService, expiryWorker } = ctx.services;
  const random = rng(SEED);
  const pick = (arr) => arr[Math.floor(random() * arr.length)];
  const customer = () => `c${1 + Math.floor(random() * CUSTOMERS)}`;
  const counts = {};
  const quiet = (p) => p.catch((err) => {
    if (!err.status || err.status >= 500) throw err; // business errors (409/410/...) are expected; 5xx are bugs
  });

  for (let round = 0; round < ROUNDS; round += 1) {
    const holdIds = await ctx.redis.hgetall(k.holdIds); // userId -> reservationId (live holds)
    const holders = Object.keys(holdIds);
    const buyers = await ctx.redis.hgetall(k.buyers);

    const ops = [];
    for (let i = 0; i < OPS_PER_ROUND; i += 1) {
      const roll = random();
      let op;
      if (roll < 0.4 || holders.length === 0) {
        op = ['reserve', () => reservationService.reserve(SALE, customer())];
      } else if (roll < 0.55) {
        const u = pick(holders);
        op = ['pay', () => paymentService.confirm({ reservationId: holdIds[u], paymentRef: `p-${holdIds[u]}`, amount: 1_000_000 })];
      } else if (roll < 0.65) {
        const u = pick(holders);
        op = ['payFail', () => paymentService.fail({ reservationId: holdIds[u], paymentRef: `f-${round}-${i}` })];
      } else if (roll < 0.75) {
        const u = pick(holders);
        op = ['cancel', () => reservationService.cancel(holdIds[u], u)];
      } else if (roll < 0.85) {
        // Make one hold expire right now, then sweep (concurrently with everything else).
        const u = pick(holders);
        op = ['expire', async () => {
          await ctx.redis.zadd(k.holds, 'XX', Date.now() - 1, u);
          return expiryWorker.sweepSale(SALE);
        }];
      } else if (roll < 0.92 && Object.keys(buyers).length) {
        const u = pick(Object.keys(buyers)); // gateway retries an already-paid payment
        op = ['repay', () => paymentService.confirm({ reservationId: buyers[u], paymentRef: `p-${buyers[u]}`, amount: 1_000_000 })];
      } else {
        // A release with a forged / stale reservation id must do nothing.
        op = ['forgedRelease', () => reservationService.releaseHold(SALE, pick(holders), 'forged-id')];
      }
      counts[op[0]] = (counts[op[0]] || 0) + 1;
      ops.push(quiet(op[1]()));
    }
    await Promise.all(ops);

    // ---- invariants after every round ----
    const inv = await expectInvariant(ctx.redis, SALE); // stock + holds + buyers == 10, stock >= 0, no waiting while stock > 0
    const sale = await ctx.db.collection('sales').findOne({ _id: SALE });
    expect(sale.soldCount).toBeLessThanOrEqual(TOTAL); // NEVER oversold
    expect(sale.soldCount).toBe(inv.buyers); //            Redis and MongoDB agree on how many were sold
    expect(new Set(sale.confirmedReservationIds).size).toBe(sale.soldCount); // no reservation counted twice
    expect(await ctx.db.collection('orders').countDocuments({ status: 'CONFIRMED' })).toBe(sale.soldCount);
  }

  // At the end, MongoDB must match Redis exactly: the reconciler finds nothing to repair.
  const reconciler = createReconciler({ db: ctx.db, redis: ctx.redis, graceMs: 0, logger: { log() {}, error() {} } });
  expect(await reconciler.reconcileSale(SALE)).toEqual({
    rebuilt: false,
    holdsRecorded: 0,
    waitlistRecorded: 0,
    staleHoldsClosed: 0,
    unrecordedPurchases: 0,
    orphanHoldsSkipped: 0,
    confirmationsReplayed: 0,
  });

  // Sanity: the run really exercised every kind of operation.
  for (const op of ['reserve', 'pay', 'payFail', 'cancel', 'expire', 'repay', 'forgedRelease']) {
    expect(counts[op]).toBeGreaterThan(10);
  }
}, 120_000);
