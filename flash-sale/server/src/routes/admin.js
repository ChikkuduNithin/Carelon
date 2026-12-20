const express = require('express');
const { requireAdmin } = require('../middleware/auth');
const { validateBody } = require('../middleware/validate');
const { createSaleSchema } = require('../services/saleService');

/** Admin-only endpoints (X-Admin-Key). */
function adminRouter({ saleService, expiryWorker, reconciler, adminKey }) {
  const router = express.Router();
  router.use(requireAdmin(adminKey));

  // POST /api/admin/sales -> schedule a sale (MongoDB record + Redis live state).
  router.post('/sales', validateBody(createSaleSchema), async (req, res) => {
    const sale = await saleService.createSale(req.validBody);
    res.status(201).json(sale);
  });

  // POST /api/admin/sales/:saleId/release-expired -> run the expiry sweep now.
  // The background worker does the same every second; this is for operators and demos.
  router.post('/sales/:saleId/release-expired', async (req, res) => {
    await saleService.getSale(req.params.saleId); // 404 if the sale does not exist
    res.json(await expiryWorker.sweepSale(req.params.saleId));
  });

  // POST /api/admin/sales/:saleId/rebuild-cache -> disaster recovery: rebuild
  // the sale's Redis state (stock, holds, waitlist, buyers) from MongoDB.
  // A sale whose Redis state is complete is left alone ({ skipped: true }), because
  // MongoDB can lag Redis and a rebuild would drop live holds. ?force=1 overwrites it.
  router.post('/sales/:saleId/rebuild-cache', async (req, res) => {
    res.json(await saleService.rebuildRedisFromMongo(req.params.saleId, { force: req.query.force === '1' }));
  });

  // POST /api/admin/sales/:saleId/reconcile -> run the Redis<->MongoDB repair now.
  router.post('/sales/:saleId/reconcile', async (req, res) => {
    await saleService.getSale(req.params.saleId); // 404 if unknown
    res.json(await reconciler.reconcileSale(req.params.saleId));
  });

  return router;
}

module.exports = { adminRouter };
