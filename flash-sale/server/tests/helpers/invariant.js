const { saleKeys } = require('../../src/redis/keys');

/**
 * THE invariant of the whole system. Every unit is in exactly one place:
 *   free in stock  +  held in a cart  +  bought  ==  totalStock
 * If this ever fails, a unit was created out of nothing (oversell) or lost.
 */
async function readInventory(redis, saleId) {
  const k = saleKeys(saleId);
  const [stock, holds, buyers, waitlist, total] = await Promise.all([
    redis.get(k.stock),
    redis.zcard(k.holds),
    redis.scard(k.buyers),
    redis.zcard(k.waitlist),
    redis.hget(k.meta, 'totalStock'),
  ]);
  return { stock: Number(stock), holds, buyers, waitlist, total: Number(total) };
}

async function expectInvariant(redis, saleId) {
  const inv = await readInventory(redis, saleId);
  expect(inv.stock).toBeGreaterThanOrEqual(0);
  expect(inv.stock + inv.holds + inv.buyers).toBe(inv.total);
  // Nobody waits while a unit sits free in stock.
  if (inv.waitlist > 0) expect(inv.stock).toBe(0);
  return inv;
}

module.exports = { readInventory, expectInvariant };
