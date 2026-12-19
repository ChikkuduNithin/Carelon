const express = require('express');
const { requireAdmin } = require('../middleware/auth');
const { validateBody } = require('../middleware/validate');
const { createSaleSchema } = require('../services/saleService');

/** Admin-only endpoints (X-Admin-Key). */
function adminRouter({ saleService, expiryWorker, adminKey }) {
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

  return router;
}

module.exports = { adminRouter };
