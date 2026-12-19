const express = require('express');
const { requireCustomer } = require('../middleware/auth');

/** Customer-facing sale endpoints. */
function salesRouter({ saleService, reservationService }) {
  const router = express.Router();

  // GET /api/sales/:saleId -> sale details, live status, stock left, server time. Public.
  router.get('/:saleId', async (req, res) => {
    res.json(await saleService.getSale(req.params.saleId));
  });

  // POST /api/sales/:saleId/reserve -> "Add to Cart".
  // 201 RESERVED | 200 already reserved | 202 WAITLISTED | 403/404/409/410 | 503
  // No Idempotency-Key needed: the Lua script already returns the same hold to
  // the same customer however many times they click.
  router.post('/:saleId/reserve', requireCustomer, async (req, res) => {
    const { httpStatus, body } = await reservationService.reserve(req.params.saleId, req.userId);
    res.status(httpStatus).json(body);
  });

  return router;
}

module.exports = { salesRouter };
