const DUPLICATE_KEY = 11000;

/**
 * MongoDB access for `reservations`: one document per (sale, customer).
 *
 * Redis DECIDES; MongoDB RECORDS. Every decision Redis makes carries a
 * sequence number (seq) that only goes up. We store the last applied seq as
 * `lastSeq` and only write if the new seq is HIGHER. So if two writes for the
 * same customer reach MongoDB in the wrong order (e.g. "WAITLISTED" arrives
 * after "promoted to RESERVED"), the older one is ignored instead of
 * overwriting the newer state.
 */
function createReservationRepo(db) {
  const reservations = db.collection('reservations');

  /** Returns true if written, false if MongoDB already had a newer state (stale write ignored). */
  async function applyIfNewer(saleId, userId, seq, set, unset = []) {
    const now = new Date();
    const update = {
      $set: { ...set, lastSeq: seq, updatedAt: now },
      $setOnInsert: { createdAt: now },
    };
    if (unset.length) update.$unset = Object.fromEntries(unset.map((f) => [f, '']));
    try {
      await reservations.updateOne(
        {
          saleId,
          userId,
          // A purchase is FINAL: no Redis-side decision (a stale one, or a repair
          // after Redis lost its last second) may turn CONFIRMED back into a hold.
          status: { $ne: 'CONFIRMED' },
          $or: [{ lastSeq: { $exists: false } }, { lastSeq: { $lt: seq } }],
        },
        update,
        { upsert: true }
      );
      return true;
    } catch (err) {
      // The document exists but is CONFIRMED or has a newer lastSeq, so the filter did not match
      // and the upsert tried to insert a second document for (saleId, userId).
      // The unique index refused it: this write is stale, ignore it.
      if (err.code === DUPLICATE_KEY) return false;
      throw err;
    }
  }

  return {
    markReserved: (saleId, userId, seq, { reservationId, expiresAt }) =>
      applyIfNewer(saleId, userId, seq, { status: 'RESERVED', reservationId, expiresAt }),

    markWaitlisted: (saleId, userId, seq) =>
      applyIfNewer(saleId, userId, seq, { status: 'WAITLISTED', waitlistSeq: seq }, ['reservationId', 'expiresAt']),

    /** The hold ended without a purchase: EXPIRED, CANCELLED or PAYMENT_FAILED. */
    markReleased: (saleId, userId, seq, status) =>
      applyIfNewer(saleId, userId, seq, { status, releasedAt: new Date() }, ['expiresAt']),

    /** Paid. CONFIRMED is final (nothing can come after it), so no seq check is needed. */
    markConfirmed: (reservationId, orderId) =>
      reservations.updateOne(
        { reservationId },
        { $set: { status: 'CONFIRMED', orderId, confirmedAt: new Date(), updatedAt: new Date() }, $unset: { expiresAt: '' } }
      ),

    /**
     * Charged but no unit (e.g. the MongoDB sold-count guard refused the sale):
     * terminal, the customer is owed a refund. Never overwrites a CONFIRMED purchase.
     */
    markRefundRequired: (reservationId, orderId) =>
      reservations.updateOne(
        { reservationId, status: { $ne: 'CONFIRMED' } },
        {
          $set: { status: 'REFUND_REQUIRED', orderId, releasedAt: new Date(), updatedAt: new Date() },
          $unset: { expiresAt: '' },
        }
      ),

    findBySaleAndUser: (saleId, userId) => reservations.findOne({ saleId, userId }),
    findByReservationId: (reservationId) => reservations.findOne({ reservationId }),
  };
}

module.exports = { createReservationRepo };
