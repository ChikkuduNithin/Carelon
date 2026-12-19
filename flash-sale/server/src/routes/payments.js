const express = require('express');
const { requireGatewaySignature } = require('../middleware/gatewaySignature');
const { idempotency } = require('../middleware/idempotency');
const { validateBody } = require('../middleware/validate');
const { confirmSchema, failureSchema } = require('../services/paymentService');

/**
 * Server-to-server callbacks from the payment gateway.
 * Every request must be HMAC-signed (X-Payment-Signature) and carry an Idempotency-Key.
 */
function paymentsRouter({ paymentService, redis, webhookSecret }) {
  const router = express.Router();
  router.use(requireGatewaySignature(webhookSecret));

  // POST /api/payments/confirm -> payment succeeded.
  // 200 CONFIRMED | 400 AMOUNT_MISMATCH | 404 | 409 SOLD_COUNT_GUARD | 410 RESERVATION_EXPIRED (refund)
  router.post('/confirm', idempotency({ redis, scope: 'pay-confirm' }), validateBody(confirmSchema), async (req, res) => {
    const { httpStatus, body } = await paymentService.confirm(req.validBody);
    res.status(httpStatus).json(body);
  });

  // POST /api/payments/failure -> payment failed: release the unit.
  // 200 { status: PAYMENT_FAILED, released, promotedUserId? } | 404 | 409 ALREADY_PAID
  router.post('/failure', idempotency({ redis, scope: 'pay-failure' }), validateBody(failureSchema), async (req, res) => {
    res.json(await paymentService.fail(req.validBody));
  });

  return router;
}

module.exports = { paymentsRouter };
