const crypto = require('crypto');
const { AppError } = require('../errors');

const DUPLICATE_KEY = 11000;

/**
 * MongoDB access for `orders`. Unique indexes on reservationId and paymentRef
 * mean a reservation becomes at most ONE order, and one payment is recorded
 * at most ONCE, however many times the gateway calls us.
 */
function createOrderRepo(db) {
  const orders = db.collection('orders');

  return {
    findByReservationId: (reservationId) => orders.findOne({ reservationId }),

    /**
     * Inserts the order, or returns the existing one for this reservation
     * (a retry). status: CONFIRMED | REFUND_REQUIRED.
     */
    async createOnce({ saleId, userId, reservationId, paymentRef, amount, status, reason }) {
      const order = {
        _id: crypto.randomUUID(),
        saleId,
        userId,
        reservationId,
        paymentRef,
        amount,
        status,
        ...(reason && { reason }),
        createdAt: new Date(),
      };
      try {
        await orders.insertOne(order);
        return order;
      } catch (err) {
        if (err.code !== DUPLICATE_KEY) throw err;
        const existing = await orders.findOne({ reservationId });
        if (existing) return existing;
        // Duplicate paymentRef on a DIFFERENT reservation: the gateway reused a payment id.
        throw new AppError(409, 'DUPLICATE_PAYMENT_REF', 'This paymentRef was already used for another reservation');
      }
    },
  };
}

module.exports = { createOrderRepo };
