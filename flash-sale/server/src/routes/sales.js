const express = require('express');

/** Public, customer-facing sale endpoints. */
function salesRouter({ saleService }) {
  const router = express.Router();

  // GET /api/sales/:saleId -> sale details, live status, stock left, server time.
  router.get('/:saleId', async (req, res) => {
    res.json(await saleService.getSale(req.params.saleId));
  });

  return router;
}

module.exports = { salesRouter };
