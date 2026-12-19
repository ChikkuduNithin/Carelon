const { AppError } = require('../errors');

const DUPLICATE_KEY = 11000;

/** All MongoDB access for the `sales` collection lives here. */
function createSaleRepo(db) {
  const sales = db.collection('sales');

  return {
    async insert(sale) {
      try {
        await sales.insertOne(sale);
      } catch (err) {
        if (err.code === DUPLICATE_KEY) {
          throw new AppError(409, 'SALE_EXISTS', `Sale "${sale._id}" already exists`);
        }
        throw err;
      }
    },
    findById: (saleId) => sales.findOne({ _id: saleId }),

    /**
     * THE LAST LINE OF DEFENCE against overselling, enforced by MongoDB itself.
     * One single-document atomic update (no transaction needed):
     *   only if soldCount < totalStock          -> never more than 10 sold
     *   only if this reservation is not counted -> a retry never counts twice
     * Even if Redis lost data and handed out an extra hold, the 11th payment
     * cannot pass this line.
     * Returns 'RECORDED' | 'ALREADY_RECORDED' | 'OVER_CAPACITY'.
     */
    async recordSale(saleId, reservationId) {
      const r = await sales.updateOne(
        {
          _id: saleId,
          $expr: { $lt: ['$soldCount', '$totalStock'] },
          confirmedReservationIds: { $ne: reservationId },
        },
        { $inc: { soldCount: 1 }, $push: { confirmedReservationIds: reservationId } }
      );
      if (r.modifiedCount === 1) return 'RECORDED';
      const counted = await sales.countDocuments({ _id: saleId, confirmedReservationIds: reservationId });
      return counted ? 'ALREADY_RECORDED' : 'OVER_CAPACITY';
    },
    findAll: () => sales.find({}).toArray(),
    deleteById: (saleId) => sales.deleteOne({ _id: saleId }),
  };
}

module.exports = { createSaleRepo };
