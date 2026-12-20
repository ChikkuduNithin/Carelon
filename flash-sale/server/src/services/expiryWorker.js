const { saleKeys } = require('../redis/keys');
const { guardRedis } = require('../redis/guard');
const { redisTimeToMs } = require('../redis/time');

const BATCH = 100;
// Releases run side by side, this many at a time. Each one is a Redis script plus
// two MongoDB writes; on a hosted database that is several network round trips, so
// doing them one after another turned a burst of 44 expiries into half a minute.
const CONCURRENCY = 20;
// Holds can outlive the sale end by up to one hold TTL (max 1 h), so keep
// sweeping sales that ended within the last 2 hours.
const SWEEP_AFTER_END_MS = 2 * 60 * 60 * 1000;

/**
 * Releases unpaid holds whose 10 minutes are up.
 *
 * Why a sweeper and not Redis key expiry (TTL + keyspace notifications)?
 * Those notifications are fire-and-forget: if no server is listening at the
 * moment a key expires, the event is lost and the unit would never come back.
 * Instead, holds sit in a sorted set scored by expiry time, and the sweeper
 * asks "which scores are below now?" every second. Nothing can be missed.
 *
 * Safe to run on EVERY server at once: release.lua re-checks expiry and the
 * reservation id atomically, so two sweepers can never release a hold twice.
 */
function createExpiryWorker({ db, redis, reservationService, intervalMs = 1000, logger = console }) {
  let timer = null;
  let running = false;

  /** Releases every expired hold of one sale. Returns { released, promoted }. */
  async function sweepSale(saleId) {
    const k = saleKeys(saleId);
    let released = 0;
    let promoted = 0;

    for (;;) {
      const nowMs = redisTimeToMs(await guardRedis(() => redis.time()));
      const expiredUsers = await guardRedis(() => redis.zrangebyscore(k.holds, '-inf', nowMs, 'LIMIT', 0, BATCH));
      if (expiredUsers.length === 0) break;

      const reservationIds = await guardRedis(() => redis.hmget(k.holdIds, ...expiredUsers));
      let releasedThisBatch = 0;
      for (let from = 0; from < expiredUsers.length; from += CONCURRENCY) {
        const chunk = [];
        for (let i = from; i < Math.min(from + CONCURRENCY, expiredUsers.length); i += 1) {
          if (!reservationIds[i]) continue; // corrupted entry with no reservation id: skip, never loop on it
          chunk.push(
            reservationService.releaseHold(saleId, expiredUsers[i], reservationIds[i], {
              expiredOnly: true,
              finalStatus: 'EXPIRED',
            })
          );
        }
        // Safe to overlap: each release is atomic in Lua (a hold can only be released once and
        // each promotion pops a different head of the line), and the MongoDB writes are seq-ordered.
        for (const r of await Promise.all(chunk)) {
          if (r.outcome !== 'NOOP') releasedThisBatch += 1;
          if (r.outcome === 'PROMOTED') promoted += 1;
        }
      }
      released += releasedThisBatch;
      // Stop when the batch was the last one, OR when it freed nothing: the same
      // unreleasable entries would come back forever (the next tick retries).
      if (expiredUsers.length < BATCH || releasedThisBatch === 0) break;
    }
    return { released, promoted };
  }

  /**
   * Sales to sweep. Expiry is Redis-only work, so a MongoDB outage must not
   * stop it: if the lookup fails, keep using the last list we got.
   */
  let knownSaleIds = [];
  async function recentSaleIds() {
    try {
      const sales = await db
        .collection('sales')
        .find({ endAt: { $gt: new Date(Date.now() - SWEEP_AFTER_END_MS) } }, { projection: { _id: 1 } })
        .toArray();
      knownSaleIds = sales.map((s) => s._id);
    } catch (err) {
      logger.error(`[expiry] sale lookup failed, using last known list: ${err.message}`);
    }
    return knownSaleIds;
  }

  /** One pass over every recent sale. */
  async function sweepAll() {
    const saleIds = await recentSaleIds();
    const total = { released: 0, promoted: 0 };
    for (const _id of saleIds) {
      const r = await sweepSale(_id);
      total.released += r.released;
      total.promoted += r.promoted;
    }
    return total;
  }

  async function tick() {
    if (running) return; // never overlap two sweeps on one server
    running = true;
    try {
      const r = await sweepAll();
      if (r.released) logger.log(`[expiry] released ${r.released} hold(s), promoted ${r.promoted}`);
    } catch (err) {
      logger.error(`[expiry] sweep failed: ${err.message}`); // retried on the next tick
    } finally {
      running = false;
    }
  }

  return {
    sweepSale,
    sweepAll,
    start() {
      if (!timer) {
        timer = setInterval(tick, intervalMs);
        timer.unref(); // do not keep the process alive just for this
      }
    },
    stop() {
      clearInterval(timer);
      timer = null;
    },
  };
}

module.exports = { createExpiryWorker };
