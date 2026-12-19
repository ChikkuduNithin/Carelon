/**
 * Creates every MongoDB index the app relies on. Safe to run on every boot
 * (createIndex does nothing if the index already exists).
 *
 * The UNIQUE indexes are not just for speed: they are correctness guards that
 * MongoDB enforces itself, even if application code has a bug or a request is
 * retried.
 */
async function ensureIndexes(db) {
  // sales: _id is the saleId, already unique. No extra index needed.

  const reservations = db.collection('reservations');
  await reservations.createIndexes([
    // One reservation document per customer per sale -> no duplicate allocations.
    { key: { saleId: 1, userId: 1 }, name: 'uniq_sale_user', unique: true },
    // Look up a reservation by its public id (API paths, payment callbacks).
    { key: { reservationId: 1 }, name: 'uniq_reservation_id', unique: true, sparse: true },
    // Reconciler: find active holds by expiry.
    { key: { saleId: 1, status: 1, expiresAt: 1 }, name: 'sale_status_expiry' },
    // Rebuild the waitlist in arrival order.
    { key: { saleId: 1, status: 1, waitlistSeq: 1 }, name: 'sale_status_seq' },
  ]);

  const orders = db.collection('orders');
  await orders.createIndexes([
    // A reservation can become at most one order, however many times the gateway calls us.
    { key: { reservationId: 1 }, name: 'uniq_order_reservation', unique: true },
    // The same payment can never be recorded twice.
    { key: { paymentRef: 1 }, name: 'uniq_payment_ref', unique: true },
  ]);
}

module.exports = { ensureIndexes };
