const crypto = require('crypto');
const { AppError } = require('../errors');
const { saleKeys } = require('../redis/keys');
const { guardRedis, execResults } = require('../redis/guard');
const { redisTimeToMs } = require('../redis/time');
const { createReservationRepo } = require('../repositories/reservationRepo');
const { saleStateUnavailable, missingSaleError } = require('./saleState');

const FINAL_STATUSES = new Set(['CONFIRMED', 'EXPIRED', 'PAYMENT_FAILED', 'CANCELLED', 'REFUND_REQUIRED']);

const dbUnavailable = () =>
  new AppError(503, 'DB_UNAVAILABLE', 'Could not record your reservation. Nothing was held for you; please retry.');

// The customer KEEPS their hold; only its MongoDB record could not be refreshed.
const recordPending = () =>
  new AppError(503, 'DB_UNAVAILABLE', 'Your hold is kept, but its record could not be saved yet. Please retry.');

function createReservationService({ db, redis, logger = console }) {
  const repo = createReservationRepo(db);

  /**
   * Gives a held unit back (to waitlist #1, or to stock). Atomic in Redis.
   * Then records in MongoDB: the released customer's final status (if given)
   * and the promoted customer's new hold.
   *
   * options.expiredOnly  release only if the hold has really expired (sweeper)
   * options.finalStatus  EXPIRED | CANCELLED | PAYMENT_FAILED for the released customer
   */
  async function releaseHold(saleId, userId, reservationId, { expiredOnly = false, finalStatus } = {}) {
    const k = saleKeys(saleId);
    const r = await guardRedis(() =>
      redis.releaseUnit(
        k.meta, k.stock, k.holds, k.holdIds, k.waitlist, k.seq,
        userId, reservationId, crypto.randomUUID(), expiredOnly ? '1' : '0'
      )
    );
    const [outcome, seq] = r;
    if (outcome === 'STATE_MISSING') throw saleStateUnavailable();
    const result = { outcome, seq };
    if (outcome === 'NOOP') return result;

    if (finalStatus) {
      try {
        await repo.markReleased(saleId, userId, seq, finalStatus);
      } catch (err) {
        logger.error(`[release] ${userId} released but MongoDB status write failed: ${err.message}`);
      }
    }

    if (outcome === 'PROMOTED') {
      const [, , promotedUserId, promotedReservationId, expiresAtMs] = r;
      Object.assign(result, { promotedUserId, promotedReservationId, expiresAt: new Date(Number(expiresAtMs)) });
      try {
        await repo.markReserved(saleId, promotedUserId, seq, {
          reservationId: promotedReservationId,
          expiresAt: result.expiresAt,
        });
      } catch (err) {
        // Redis already gave them the unit (Redis is the live truth). The
        // reconciler (F6) writes the missing MongoDB record later.
        logger.error(`[release] promoted ${promotedUserId} but MongoDB write failed: ${err.message}`);
      }
    }
    return result;
  }

  /**
   * Undo a waitlist spot whose MongoDB record failed. ZREM is atomic, but the
   * answer matters: 0 means the customer is NO LONGER waiting, because a release
   * promoted them in the meantime. They now hold a unit the customer was just
   * told they do not have, so give that unit back too, or it would sit unpaid
   * for a full hold TTL with nobody knowing.
   */
  async function abandonWaitlistSpot(saleId, userId) {
    const k = saleKeys(saleId);
    const removed = await guardRedis(() => redis.zrem(k.waitlist, userId));
    if (removed) return;
    const reservationId = await guardRedis(() => redis.hget(k.holdIds, userId));
    if (reservationId) await releaseHold(saleId, userId, reservationId, { finalStatus: 'CANCELLED' });
  }

  /**
   * "Add to Cart". Redis decides atomically; then MongoDB records the decision.
   * Returns { httpStatus, body }.
   */
  async function reserve(saleId, userId) {
    const k = saleKeys(saleId);
    const newReservationId = crypto.randomUUID();

    const r = await guardRedis(() =>
      redis.reserveUnit(k.meta, k.stock, k.holds, k.holdIds, k.waitlist, k.buyers, k.seq, userId, newReservationId)
    );
    const outcome = r[0];

    switch (outcome) {
      case 'RESERVED': {
        const [, reservationId, expiresAtMs, seq] = r;
        const expiresAt = new Date(Number(expiresAtMs));
        try {
          await repo.markReserved(saleId, userId, seq, { reservationId, expiresAt });
        } catch (err) {
          // COMPENSATION: Redis gave this customer a unit, but we could not
          // record it durably. Give the unit back (to waitlist #1 or to stock)
          // and tell the customer to retry. No unit is ever lost.
          logger.error(`[reserve] MongoDB write failed, releasing hold of ${userId}: ${err.message}`);
          await releaseHold(saleId, userId, reservationId);
          throw dbUnavailable();
        }
        return { httpStatus: 201, body: { status: 'RESERVED', reservationId, expiresAt: expiresAt.toISOString() } };
      }

      case 'ALREADY_RESERVED': {
        const [, reservationId, expiresAtMs, seq] = r;
        const expiresAt = new Date(Number(expiresAtMs));
        // SELF-HEALING. The first click may have been decided in Redis but never
        // recorded (process died between the two steps, or the reply was lost and
        // the command was re-sent). The hold is real, so make sure MongoDB has
        // it; payments and cancels look the reservation up there. `seq` is the
        // sale's latest decision number, so any newer decision still wins.
        const doc = await repo.findBySaleAndUser(saleId, userId);
        if (!(doc && doc.status === 'RESERVED' && doc.reservationId === reservationId)) {
          try {
            await repo.markReserved(saleId, userId, seq, { reservationId, expiresAt });
          } catch (err) {
            logger.error(`[reserve] could not re-record hold of ${userId}: ${err.message}`);
            throw recordPending();
          }
        }
        return { httpStatus: 200, body: { status: 'RESERVED', reservationId, expiresAt: expiresAt.toISOString() } };
      }

      case 'WAITLISTED': {
        const [, position, seq, promotedUserId, promotedReservationId, promotedExpiresAtMs] = r;
        // A unit was free while people were already waiting: reserve.lua gave it to
        // the head of the line (FIFO). Record that hold too.
        if (promotedUserId) {
          try {
            await repo.markReserved(saleId, promotedUserId, seq, {
              reservationId: promotedReservationId,
              expiresAt: new Date(Number(promotedExpiresAtMs)),
            });
          } catch (err) {
            // Redis already decided; the reconciler writes the missing record later.
            logger.error(`[reserve] promoted ${promotedUserId} but MongoDB write failed: ${err.message}`);
          }
        }
        try {
          await repo.markWaitlisted(saleId, userId, seq);
        } catch (err) {
          logger.error(`[reserve] MongoDB write failed, removing ${userId} from waitlist: ${err.message}`);
          await abandonWaitlistSpot(saleId, userId);
          throw dbUnavailable();
        }
        return { httpStatus: 202, body: { status: 'WAITLISTED', position } };
      }

      case 'HOLD_EXPIRED':
        throw new AppError(409, 'HOLD_EXPIRED', 'Your hold has expired. Its phone is being passed on; try again in a moment.');

      case 'ALREADY_WAITLISTED':
        return { httpStatus: 202, body: { status: 'WAITLISTED', position: r[1] } };

      case 'NOT_STARTED':
        throw new AppError(403, 'SALE_NOT_STARTED', 'The sale has not started yet', {
          startAt: new Date(Number(r[1])).toISOString(),
        });
      case 'ENDED':
        throw new AppError(410, 'SALE_ENDED', 'The sale has ended');
      case 'ALREADY_PURCHASED':
        throw new AppError(409, 'ALREADY_PURCHASED', 'You have already bought this item (limit 1 per customer)');
      case 'SOLD_OUT':
        throw new AppError(409, 'SOLD_OUT', 'Sold out, and the waitlist is full');
      case 'SALE_NOT_FOUND':
        throw await missingSaleError(db, saleId); // 404, or 503 if MongoDB has it but Redis lost it
      case 'STATE_MISSING':
        throw saleStateUnavailable();
      default:
        throw new Error(`Unexpected reserve outcome: ${outcome}`);
    }
  }

  /**
   * GET /api/sales/:saleId/reservations/me: what does this customer have?
   * Waitlisted customers POLL this every few seconds to learn their position,
   * or that they were promoted to RESERVED.
   *
   * Live states (RESERVED, WAITLISTED) come from REDIS, the live truth, in
   * one round trip. Final states (CONFIRMED, EXPIRED, ...) come from MongoDB.
   */
  async function getMyStatus(saleId, userId) {
    const k = saleKeys(saleId);
    const [metaExists, heldUntil, reservationId, rank, isBuyer, time] = await guardRedis(async () =>
      execResults(
        await redis
          .multi()
          .exists(k.meta)
          .zscore(k.holds, userId)
          .hget(k.holdIds, userId)
          .zrank(k.waitlist, userId)
          .hexists(k.buyers, userId)
          .time()
          .exec()
      )
    );
    if (!metaExists) throw await missingSaleError(db, saleId);
    const nowMs = redisTimeToMs(time);

    if (heldUntil !== null) {
      const expiresAtMs = Number(heldUntil);
      // The sweeper may not have run yet: report an expired hold honestly.
      if (expiresAtMs <= nowMs) return { status: 'EXPIRED', reservationId };
      return {
        status: 'RESERVED',
        reservationId,
        expiresAt: new Date(expiresAtMs).toISOString(),
        secondsLeft: Math.floor((expiresAtMs - nowMs) / 1000),
      };
    }
    if (rank !== null) return { status: 'WAITLISTED', position: rank + 1 };

    const doc = await repo.findBySaleAndUser(saleId, userId);
    if (isBuyer) return { status: 'CONFIRMED', reservationId: doc?.reservationId, orderId: doc?.orderId };
    if (!doc) throw new AppError(404, 'NO_RESERVATION', 'You have not added this item to your cart');
    if (FINAL_STATUSES.has(doc.status)) {
      return { status: doc.status, reservationId: doc.reservationId, ...(doc.orderId && { orderId: doc.orderId }) };
    }
    // MongoDB still says RESERVED/WAITLISTED but Redis (the live truth) holds
    // nothing for them: the hold was released and MongoDB has not caught up.
    return { status: 'RELEASED' };
  }

  /**
   * DELETE /api/reservations/:reservationId: the customer empties their cart.
   * Idempotent: cancelling twice returns released:false the second time.
   */
  async function cancel(reservationId, userId) {
    const doc = await repo.findByReservationId(reservationId);
    if (!doc) throw new AppError(404, 'RESERVATION_NOT_FOUND', 'No such reservation');
    if (doc.userId !== userId) throw new AppError(403, 'FORBIDDEN', 'This reservation belongs to another customer');

    const r = await releaseHold(doc.saleId, userId, reservationId, { finalStatus: 'CANCELLED' });
    return {
      status: r.outcome === 'NOOP' ? doc.status : 'CANCELLED',
      released: r.outcome !== 'NOOP',
      ...(r.promotedUserId && { promotedUserId: r.promotedUserId }),
    };
  }

  return { reserve, releaseHold, getMyStatus, cancel };
}

module.exports = { createReservationService };
