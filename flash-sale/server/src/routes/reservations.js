const express = require('express');
const { requireCustomer } = require('../middleware/auth');

function reservationsRouter({ reservationService }) {
  const router = express.Router();

  // DELETE /api/reservations/:reservationId -> customer empties the cart.
  // 200 { status, released, promotedUserId? } | 403 not yours | 404
  router.delete('/:reservationId', requireCustomer, async (req, res) => {
    res.json(await reservationService.cancel(req.params.reservationId, req.userId));
  });

  return router;
}

module.exports = { reservationsRouter };
