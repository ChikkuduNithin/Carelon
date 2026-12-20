const { saleKeys } = require('../redis/keys');
const { guardRedis, execResults } = require('../redis/guard');
const { redisTimeToMs } = require('../redis/time');
const { createReservationRepo } = require('../repositories/reservationRepo');

/**
 * Repairs drift between Redis (live truth) and MongoDB (durable record).
 *
 * Without multi-document transactions, a crash between "Redis decided" and
 * "MongoDB recorded" can leave them out of step. Compensation handles most
 * failures at request time; this job catches whatever slips through (e.g. the
 * server process dying mid-request). Runs at boot and every 60 s.
 *
 * Redis wins for LIVE states (holds, waitlist). Records younger than `graceMs`
 * are skipped, because their MongoDB write may simply still be in flight.
 */
function createReconciler({ db, redis, ensureRedisState, intervalMs = 60_000, graceMs = 30_000, logger = console }) {
  const repo = createReservationRepo(db);
  let timer = null;
  let running = false;

  async function reconcileSale(saleId) {
    const k = saleKeys(saleId);
    // First make sure Redis has COMPLETE state (rebuild from MongoDB if a key
    // was lost) and that its seq counter is not behind MongoDB.
    const rebuilt = ensureRedisState ? await ensureRedisState(saleId) : false;
    const [holdsFlat, holdIds, waitFlat, buyers, seqRaw, holdTtlMs, time] = await guardRedis(async () =>
      execResults(
        await redis
          .multi()
          .zrange(k.holds, 0, -1, 'WITHSCORES')
          .hgetall(k.holdIds)
          .zrange(k.waitlist, 0, -1, 'WITHSCORES')
          .hgetall(k.buyers)
          .get(k.seq)
          .hget(k.meta, 'holdTtlMs')
          .time()
          .exec()
      )
    );
    // Any decision Redis makes from now on gets a seq ABOVE this one, so writes
    // tagged with it can never overwrite a newer decision.
    const currentSeq = Number(seqRaw || 0);
    // Two clocks, each compared only with timestamps from the SAME clock, so
    // skew between this app server and Redis cannot make the grace check fire
    // early or late:
    //  - Redis-derived times (hold expiry, heldSince) vs Redis TIME;
    //  - MongoDB `updatedAt` (written by Node via applyIfNewer) vs Node's clock.
    const redisNowMs = redisTimeToMs(time);
    const nodeNowMs = Date.now();
    const fixed = { rebuilt, holdsRecorded: 0, waitlistRecorded: 0, staleHoldsClosed: 0, unrecordedPurchases: 0, orphanHoldsSkipped: 0, confirmationsReplayed: 0 };

    const docs = await db.collection('reservations').find({ saleId }).toArray();
    const docByUser = new Map(docs.map((d) => [d.userId, d]));

    // a) Redis holds a unit for someone MongoDB does not show as RESERVED.
    for (let i = 0; i < holdsFlat.length; i += 2) {
      const userId = holdsFlat[i];
      const expiresAtMs = Number(holdsFlat[i + 1]);
      const heldSince = expiresAtMs - Number(holdTtlMs);
      const doc = docByUser.get(userId);
      if (redisNowMs - heldSince < graceMs) continue;
      // A corrupted hold with no reservation id cannot be recorded: writing
      // reservationId null/undefined would collide on the sparse unique index.
      // The expiry sweeper removes such entries; just report it here.
      if (!holdIds[userId]) {
        logger.error(`[reconcile] ${saleId}/${userId}: hold in Redis has no reservation id; skipped`);
        fixed.orphanHoldsSkipped += 1;
        continue;
      }
      if (doc && doc.status === 'RESERVED' && doc.reservationId === holdIds[userId]) continue;
      if (doc && doc.status === 'CONFIRMED') {
        // MongoDB says PAID but Redis still holds the unit as an unpaid hold: Redis
        // lost the confirmation (e.g. an AOF restart dropped its last second). Never
        // write the hold over the purchase; finish the confirmation in Redis instead,
        // or the sweeper would resell this customer's phone when the hold expires.
        if (doc.reservationId === holdIds[userId]) {
          const [outcome] = await guardRedis(() => redis.confirmUnit(k.holds, k.holdIds, k.buyers, k.seq, userId, doc.reservationId));
          logger.error(`[reconcile][ALERT] ${saleId}/${userId}: paid in MongoDB but still held in Redis; confirm replayed -> ${outcome}`);
          if (outcome === 'CONFIRMED') fixed.confirmationsReplayed += 1;
        }
        continue;
      }
      if (await repo.markReserved(saleId, userId, currentSeq, { reservationId: holdIds[userId], expiresAt: new Date(expiresAtMs) })) {
        fixed.holdsRecorded += 1;
      }
    }

    // b) Redis has someone waiting whom MongoDB does not show as WAITLISTED.
    for (let i = 0; i < waitFlat.length; i += 2) {
      const userId = waitFlat[i];
      const doc = docByUser.get(userId);
      if (doc && doc.status === 'WAITLISTED') continue;
      // Tag with their own arrival seq: if MongoDB already has something newer, nothing changes.
      if (await repo.markWaitlisted(saleId, userId, Number(waitFlat[i + 1]))) fixed.waitlistRecorded += 1;
    }

    // c) MongoDB says RESERVED, but Redis no longer holds that unit for them.
    for (const doc of docs) {
      if (doc.status !== 'RESERVED' || nodeNowMs - doc.updatedAt.getTime() < graceMs) continue;
      if (holdIds[doc.userId] === doc.reservationId) continue;
      if (buyers[doc.userId] === doc.reservationId) {
        // Paid in Redis, order not yet written. The gateway's retry finishes it; flag it for operators.
        logger.error(`[reconcile][ALERT] ${saleId}/${doc.userId}: paid in Redis, no order in MongoDB yet`);
        fixed.unrecordedPurchases += 1;
        continue;
      }
      if (await repo.markReleased(saleId, doc.userId, currentSeq, 'EXPIRED')) fixed.staleHoldsClosed += 1;
    }
    return fixed;
  }

  async function reconcileAll() {
    const sales = await db.collection('sales').find({}, { projection: { _id: 1 } }).toArray();
    const results = {};
    for (const { _id } of sales) results[_id] = await reconcileSale(_id);
    return results;
  }

  async function tick() {
    // A pass over a big sale can take longer than the interval. Two passes at once
    // would only repeat each other's work and double the load on both stores.
    if (running) return;
    running = true;
    try {
      const results = await reconcileAll();
      for (const [saleId, r] of Object.entries(results)) {
        if (Object.values(r).some(Boolean)) logger.log(`[reconcile] ${saleId}: ${JSON.stringify(r)}`);
      }
    } catch (err) {
      logger.error(`[reconcile] failed: ${err.message}`);
    } finally {
      running = false;
    }
  }

  return {
    reconcileSale,
    reconcileAll,
    tick,
    start() {
      if (!timer) {
        timer = setInterval(tick, intervalMs);
        timer.unref();
      }
    },
    stop() {
      clearInterval(timer);
      timer = null;
    },
  };
}

module.exports = { createReconciler };
