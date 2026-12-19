const { AppError } = require('../errors');

/**
 * Redis has no (or only partial) state for a sale, but the sale may exist in
 * MongoDB, e.g. after a key was evicted or Redis came back with partial data.
 * That is an OUTAGE (503, retry), not "no such sale" (404). The reconciler
 * rebuilds the state from MongoDB within a minute; admins can force it with
 * POST /api/admin/sales/:id/rebuild-cache.
 */
const saleStateUnavailable = () =>
  new AppError(503, 'SALE_STATE_UNAVAILABLE', 'Sale data is being restored. Please retry in a moment.');

/** For a sale with no Redis state at all: 503 if MongoDB knows it, otherwise 404. */
async function missingSaleError(db, saleId) {
  const known = await db.collection('sales').countDocuments({ _id: saleId }, { limit: 1 });
  return known ? saleStateUnavailable() : new AppError(404, 'SALE_NOT_FOUND', `Sale "${saleId}" not found`);
}

module.exports = { saleStateUnavailable, missingSaleError };
