const { z } = require('zod');
const { AppError } = require('../errors');
const { saleKeys } = require('../redis/keys');
const { guardRedis } = require('../redis/guard');
const { createSaleRepo } = require('../repositories/saleRepo');
const { createOrderRepo } = require('../repositories/orderRepo');
const { createReservationRepo } = require('../repositories/reservationRepo');

/** Bodies the payment gateway sends us. */
const confirmSchema = z.object({
  reservationId: z.string().min(1).max(100),
  paymentRef: z.string().min(1).max(100),
  amount: z.number().int().positive(), // paise
});
const failureSchema = z.object({
  reservationId: z.string().min(1).max(100),
  paymentRef: z.string().min(1).max(100),
  reason: z.string().max(200).optional(),
});

function createPaymentService({ db, redis, reservationService, logger = console }) {
  const sales = createSaleRepo(db);
  const orders = createOrderRepo(db);
  const reservations = createReservationRepo(db);

  function orderResponse(order) {
    if (order.status === 'CONFIRMED') {
      return { httpStatus: 200, body: { status: 'CONFIRMED', orderId: order._id, reservationId: order.reservationId } };
    }
    throw new AppError(410, 'RESERVATION_EXPIRED', 'The hold expired before payment completed. A refund is required.', {
      orderId: order._id,
      refund: true,
    });
  }

  /**
   * Payment succeeded at the gateway. Every step is idempotent, so the gateway
   * can safely retry after any failure (timeout, crash, 503):
   *   1. existing order for this reservation?  -> replay it
   *   2. amount must equal the sale price
   *   3. confirm.lua (Redis): hold -> bought, atomically, only if not expired
   *   4. MongoDB sold-count guard (never more than totalStock)
   *   5. insert the order (unique per reservation) and mark the reservation CONFIRMED
   */
  /**
   * A reservation can be paid ONCE. If the order on file came from a different
   * payment, this one is a second charge for the same phone: refund it.
   */
  function respondFor(order, paymentRef) {
    if (order.paymentRef !== paymentRef) {
      logger.error(`[ALERT] duplicate payment ${paymentRef} for reservation ${order.reservationId} (paid by ${order.paymentRef})`);
      throw new AppError(409, 'DUPLICATE_PAYMENT', 'This reservation was already paid by another payment. Refund this one.', {
        refund: true,
        orderId: order._id,
      });
    }
    return orderResponse(order);
  }

  async function confirm({ reservationId, paymentRef, amount }) {
    const existing = await orders.findByReservationId(reservationId);
    if (existing) return respondFor(existing, paymentRef);

    const reservation = await reservations.findByReservationId(reservationId);
    if (!reservation) throw new AppError(404, 'RESERVATION_NOT_FOUND', 'No such reservation');
    const { saleId, userId } = reservation;

    const sale = await sales.findById(saleId);
    if (!sale) throw new AppError(404, 'SALE_NOT_FOUND', `Sale "${saleId}" not found`);
    if (amount !== sale.salePrice) {
      // Do not touch the hold: the customer can still pay the right amount.
      throw new AppError(400, 'AMOUNT_MISMATCH', `Expected ${sale.salePrice} paise, got ${amount}`);
    }

    const k = saleKeys(saleId);
    const [outcome] = await guardRedis(() => redis.confirmUnit(k.holds, k.holdIds, k.buyers, k.seq, userId, reservationId));

    if (outcome === 'EXPIRED' || outcome === 'NOT_HELD') {
      if (outcome === 'EXPIRED') {
        // Free the unit now so waitlist #1 does not wait for the next sweep.
        await reservationService.releaseHold(saleId, userId, reservationId, { expiredOnly: true, finalStatus: 'EXPIRED' });
      }
      // The customer was charged but has no unit: record it for a refund.
      const order = await orders.createOnce({
        saleId, userId, reservationId, paymentRef, amount,
        status: 'REFUND_REQUIRED', reason: outcome,
      });
      return respondFor(order, paymentRef);
    }

    // outcome is CONFIRMED or ALREADY_CONFIRMED (a retry after a crash between steps).
    const guard = await sales.recordSale(saleId, reservationId);
    if (guard === 'OVER_CAPACITY') {
      // Should be impossible while Redis is healthy. If it ever happens (e.g.
      // Redis lost data), MongoDB refuses the oversell and we refund.
      logger.error(`[ALERT] sold-count guard blocked an oversell: sale=${saleId} reservation=${reservationId}; run rebuild-cache`);
      // The customer is refunded, so do not leave them marked as a buyer in
      // Redis (they could never try again). The unit is NOT returned to stock:
      // MongoDB says everything is sold, so Redis was over-counting.
      await guardRedis(() => redis.hdel(k.buyers, userId));
      const refundOrder = await orders.createOnce({
        saleId, userId, reservationId, paymentRef, amount,
        status: 'REFUND_REQUIRED', reason: 'SOLD_COUNT_GUARD',
      });
      // Close the reservation now (terminal), instead of leaving it RESERVED
      // until the reconciler eventually marks it EXPIRED.
      await reservations.markRefundRequired(reservationId, refundOrder._id);
      throw new AppError(409, 'SOLD_COUNT_GUARD', 'All units are already sold. A refund is required.', { refund: true });
    }

    // Two DIFFERENT payments can race through the steps above (confirm.lua says
    // ALREADY_CONFIRMED to the second). The unique index lets only one order
    // in; createOnce returns the winner, and respondFor refunds the loser.
    const order = await orders.createOnce({ saleId, userId, reservationId, paymentRef, amount, status: 'CONFIRMED' });
    if (order.paymentRef === paymentRef) await reservations.markConfirmed(reservationId, order._id);
    return respondFor(order, paymentRef);
  }

  /** Payment failed at the gateway: release the unit (to waitlist #1 or stock). */
  async function fail({ reservationId }) {
    const reservation = await reservations.findByReservationId(reservationId);
    if (!reservation) throw new AppError(404, 'RESERVATION_NOT_FOUND', 'No such reservation');
    const existingOrder = await orders.findByReservationId(reservationId);
    if (existingOrder?.status === 'CONFIRMED') {
      throw new AppError(409, 'ALREADY_PAID', 'This reservation already has a payment recorded', {
        orderId: existingOrder._id,
      });
    }
    if (existingOrder) {
      // A payment arrived but could not buy a unit (hold expired, released, or
      // the sold-count guard): nothing is held, and that charge is owed a refund.
      // It was NOT a successful purchase, so do not say "paid".
      throw new AppError(409, 'REFUND_REQUIRED', 'This reservation has no unit; its earlier payment is being refunded', {
        orderId: existingOrder._id,
        reason: existingOrder.reason,
        refund: true,
      });
    }

    const r = await reservationService.releaseHold(reservation.saleId, reservation.userId, reservationId, {
      finalStatus: 'PAYMENT_FAILED',
    });
    return {
      status: r.outcome === 'NOOP' ? reservation.status : 'PAYMENT_FAILED',
      released: r.outcome !== 'NOOP',
      ...(r.promotedUserId && { promotedUserId: r.promotedUserId }),
    };
  }

  return { confirm, fail };
}

module.exports = { createPaymentService, confirmSchema, failureSchema };
