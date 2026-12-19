const express = require('express');
const { requireAdmin } = require('../middleware/auth');
const { validateBody } = require('../middleware/validate');
const { createSaleSchema } = require('../services/saleService');

/** Admin-only endpoints (X-Admin-Key). */
function adminRouter({ saleService, adminKey }) {
  const router = express.Router();
  router.use(requireAdmin(adminKey));

  // POST /api/admin/sales -> schedule a sale (MongoDB record + Redis live state).
  router.post('/sales', validateBody(createSaleSchema), async (req, res) => {
    const sale = await saleService.createSale(req.validBody);
    res.status(201).json(sale);
  });

  return router;
}

module.exports = { adminRouter };
