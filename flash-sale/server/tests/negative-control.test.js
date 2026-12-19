/**
 * NEGATIVE CONTROL: proof that our tests CAN detect overselling.
 *
 * A test that always passes proves nothing. Here we run the classic naive
 * implementation, "read stock, check it, then write stock - 1" as separate
 * steps, under the same 20-customers-at-once load. It oversells. The atomic
 * Lua script, under the identical load, does not.
 */
const { createTestContext } = require('./helpers/testContext');
const { saleKeys } = require('../src/redis/keys');

let ctx;
beforeAll(async () => {
  ctx = await createTestContext();
});
beforeEach(() => ctx.reset());
afterAll(() => ctx.close());

const k = saleKeys('naive');
const customers = Array.from({ length: 20 }, (_, i) => `u${i + 1}`);

/** ANTI-PATTERN. Do not do this: the check and the update are separate steps. */
async function naiveReserve(redis, userId) {
  const stock = Number(await redis.get(k.stock)); // 1. read
  if (stock > 0) { //                                  2. check
    // <- every other request can run its own read+check right here (race window)
    await redis.set(k.stock, stock - 1); //            3. write
    await redis.sadd(k.buyers, userId);
    return true;
  }
  return false;
}

test('check-then-act in Node OVERSELLS: 20 customers, 10 phones, more than 10 winners', async () => {
  await ctx.redis.set(k.stock, 10);
  const results = await Promise.all(customers.map((u) => naiveReserve(ctx.redis, u)));
  const winners = results.filter(Boolean).length;

  expect(winners).toBeGreaterThan(10); // the bug: phones that do not exist were sold
  // Stock looks fine (9 or so), hiding the bug: every request wrote "10 - 1".
  expect(Number(await ctx.redis.get(k.stock))).toBeGreaterThanOrEqual(0);
});

test('the same load through atomic reserve.lua gives exactly 10 winners', async () => {
  const now = Date.now();
  await ctx.redis.hset(k.meta, { startAtMs: now - 1000, endAtMs: now + 3_600_000, holdTtlMs: 600_000, maxWaitlist: 1000 });
  await ctx.redis.set(k.stock, 10);

  const results = await Promise.all(
    customers.map((u) => ctx.redis.reserveUnit(k.meta, k.stock, k.holds, k.holdIds, k.waitlist, k.buyers, k.seq, u, `r-${u}`))
  );
  expect(results.filter((r) => r[0] === 'RESERVED')).toHaveLength(10);
  expect(results.filter((r) => r[0] === 'WAITLISTED')).toHaveLength(10);
  expect(await ctx.redis.get(k.stock)).toBe('0');
});
