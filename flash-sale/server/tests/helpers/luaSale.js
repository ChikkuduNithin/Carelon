const { saleKeys } = require('../../src/redis/keys');

/** Writes a sale's Redis state directly (no MongoDB), for testing the Lua scripts in isolation. */
async function seedLuaSale(
  redis,
  saleId,
  { stock = 10, startOffsetMs = -1000, endOffsetMs = 3_600_000, ttlMs = 600_000, maxWaitlist = 1000 } = {}
) {
  const k = saleKeys(saleId);
  const now = Date.now();
  await redis.del(...Object.values(k));
  await redis.hset(k.meta, {
    startAtMs: now + startOffsetMs,
    endAtMs: now + endOffsetMs,
    holdTtlMs: ttlMs,
    maxWaitlist,
    totalStock: stock,
  });
  await redis.set(k.stock, stock);
  return k;
}

/** Calls the three scripts with the right keys. */
function luaFor(redis, k) {
  return {
    reserve: (u, rid = `r-${u}`) =>
      redis.reserveUnit(k.meta, k.stock, k.holds, k.holdIds, k.waitlist, k.buyers, k.seq, u, rid),
    release: (u, rid, { promotedRid = `p-${u}`, expiredOnly = false } = {}) =>
      redis.releaseUnit(k.meta, k.stock, k.holds, k.holdIds, k.waitlist, k.seq, u, rid, promotedRid, expiredOnly ? '1' : '0'),
    confirm: (u, rid) => redis.confirmUnit(k.holds, k.holdIds, k.buyers, k.seq, u, rid),
  };
}

module.exports = { seedLuaSale, luaFor };
