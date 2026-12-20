const express = require('express');
const { z } = require('zod');
const { AppError } = require('../errors');
const { requireCustomer } = require('../middleware/auth');
const { validateBody } = require('../middleware/validate');
const { saleKeys } = require('../redis/keys');
const { guardRedis, execResults } = require('../redis/guard');
const { createSaleSchema } = require('../services/saleService');

/**
 * DEVELOPMENT-ONLY helpers for the React demo. NOT mounted when
 * NODE_ENV=production (see app.js).
 *
 * - /board    who holds each unit right now (the lamp row)
 * - /reset    restart the demo sale
 * - /pay      simulate the payment gateway from the browser. The gateway
 *             secret stays on the server: the browser only says
 *             "success" or "fail", and the server calls the same payment
 *             service a signed gateway callback would.
 */
function devRouter({ db, redis, saleService, paymentService }) {
  const router = express.Router();

  router.get('/sales/:saleId/board', async (req, res) => {
    const k = saleKeys(req.params.saleId);
    const [holds, buyers, waitlist, stock, exists] = await guardRedis(async () =>
      execResults(
        await redis
          .multi()
          .zrange(k.holds, 0, -1, 'WITHSCORES')
          .hkeys(k.buyers)
          .zrange(k.waitlist, 0, -1)
          .get(k.stock)
          .exists(k.meta)
          .exec()
      )
    );
    if (!exists) throw new AppError(404, 'SALE_NOT_FOUND', 'Sale not found');
    const held = [];
    for (let i = 0; i < holds.length; i += 2) held.push({ userId: holds[i], expiresAt: new Date(Number(holds[i + 1])).toISOString() });
    res.json({ stock: Number(stock), held, buyers, waitlist });
  });

  const resetSchema = z.object({
    startInSec: z.number().int().min(0).max(3600).default(10),
    totalStock: z.number().int().min(1).max(500).default(10),
    holdTtlSec: z.number().int().min(5).max(3600).default(600),
  });
  router.post('/sales/:saleId/reset', validateBody(resetSchema), async (req, res) => {
    const saleId = req.params.saleId;
    const { startInSec, totalStock, holdTtlSec } = req.validBody;
    await guardRedis(() => redis.del(...Object.values(saleKeys(saleId))));
    await Promise.all([
      db.collection('sales').deleteOne({ _id: saleId }),
      db.collection('reservations').deleteMany({ saleId }),
      db.collection('orders').deleteMany({ saleId }),
    ]);
    const startAt = new Date(Date.now() + startInSec * 1000);
    const sale = await saleService.createSale(
      createSaleSchema.parse({
        saleId,
        productName: 'Mobile Phone',
        sku: 'PHONE-001',
        originalPrice: 2_000_000,
        discountPct: 50,
        totalStock,
        startAt: startAt.toISOString(),
        endAt: new Date(startAt.getTime() + 2 * 3600 * 1000).toISOString(),
        holdTtlSec,
      })
    );
    res.status(201).json(sale);
  });

  const paySchema = z.object({ reservationId: z.string().min(1), outcome: z.enum(['success', 'fail']) });
  router.post('/pay', requireCustomer, validateBody(paySchema), async (req, res) => {
    const { reservationId, outcome } = req.validBody;
    const reservation = await db.collection('reservations').findOne({ reservationId });
    if (!reservation) throw new AppError(404, 'RESERVATION_NOT_FOUND', 'No such reservation');
    if (reservation.userId !== req.userId) throw new AppError(403, 'FORBIDDEN', 'Not your reservation');
    const paymentRef = `dev_${reservationId}_${outcome}`;

    if (outcome === 'fail') return res.json(await paymentService.fail({ reservationId, paymentRef }));
    const sale = await db.collection('sales').findOne({ _id: reservation.saleId });
    const { httpStatus, body } = await paymentService.confirm({ reservationId, paymentRef, amount: sale.salePrice });
    return res.status(httpStatus).json(body);
  });

  // Pays every cart that is open right now, side by side, through the same payment
  // service a gateway callback would use. One request instead of one per customer.
  router.post('/sales/:saleId/pay-all', async (req, res) => {
    const saleId = req.params.saleId;
    const k = saleKeys(saleId);
    const holders = await guardRedis(() => redis.zrange(k.holds, 0, -1));
    const ids = holders.length ? await guardRedis(() => redis.hmget(k.holdIds, ...holders)) : [];
    const sale = await db.collection('sales').findOne({ _id: saleId });
    if (!sale) throw new AppError(404, 'SALE_NOT_FOUND', 'Sale not found');
    const carts = ids.filter(Boolean);
    let paid = 0;
    const CONCURRENCY = 10;
    for (let i = 0; i < carts.length; i += CONCURRENCY) {
      const results = await Promise.all(
        carts.slice(i, i + CONCURRENCY).map((reservationId) =>
          paymentService
            .confirm({ reservationId, paymentRef: `dev_${reservationId}_success`, amount: sale.salePrice })
            .then((r) => r.httpStatus === 200)
            .catch(() => false)
        )
      );
      paid += results.filter(Boolean).length;
    }
    res.json({ carts: carts.length, paid, notPaid: carts.length - paid });
  });

  return router;
}

module.exports = { devRouter };
