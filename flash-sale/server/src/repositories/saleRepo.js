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
    findAll: () => sales.find({}).toArray(),
    deleteById: (saleId) => sales.deleteOne({ _id: saleId }),
  };
}

module.exports = { createSaleRepo };
