const express = require('express');
const { requireCustomer } = require('../middleware/auth');
const { rateLimit } = require('../middleware/rateLimit');

/** Customer-facing sale endpoints. */
function salesRouter({ saleService, reservationService, redis, config }) {
  const router = express.Router();

  // GET /api/sales/:saleId -> sale details, live status, stock left, server time. Public.
  router.get('/:saleId', async (req, res) => {
    res.json(await saleService.getSale(req.params.saleId));
  });

  // POST /api/sales/:saleId/reserve -> "Add to Cart".
  // 201 RESERVED | 200 already reserved | 202 WAITLISTED | 403/404/409/410 | 429 | 503
  // No Idempotency-Key needed: the Lua script already returns the same hold to
  // the same customer however many times they click.
  router.post(
    '/:saleId/reserve',
    requireCustomer,
    rateLimit({ redis, scope: 'reserve', limit: config.reserveRateLimitPerSec }),
    async (req, res) => {
      const { httpStatus, body } = await reservationService.reserve(req.params.saleId, req.userId);
      res.status(httpStatus).json(body);
    }
  );

  // GET /api/sales/:saleId/reservations/me -> my status. Waitlisted customers poll this.
  // 200 { status: RESERVED | WAITLISTED | CONFIRMED | EXPIRED | PAYMENT_FAILED | CANCELLED | RELEASED, ... }
  // 404 NO_RESERVATION | SALE_NOT_FOUND | 429
  router.get(
    '/:saleId/reservations/me',
    requireCustomer,
    rateLimit({ redis, scope: 'status', limit: config.statusRateLimitPerSec }),
    async (req, res) => {
      res.json(await reservationService.getMyStatus(req.params.saleId, req.userId));
    }
  );

  return router;
}

module.exports = { salesRouter };
