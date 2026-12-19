const express = require('express');
const defaultConfig = require('./config');
const { healthRouter } = require('./routes/health');
const { salesRouter } = require('./routes/sales');
const { reservationsRouter } = require('./routes/reservations');
const { adminRouter } = require('./routes/admin');
const { createSaleService } = require('./services/saleService');
const { createReservationService } = require('./services/reservationService');
const { createExpiryWorker } = require('./services/expiryWorker');
const { createPaymentService } = require('./services/paymentService');
const { paymentsRouter } = require('./routes/payments');
const { createReconciler } = require('./services/reconciler');
const { devRouter } = require('./routes/dev');
const path = require('path');
const fs = require('fs');
const { notFound, errorHandler } = require('./middleware/errorHandler');

/**
 * Builds the Express app from its dependencies.
 * The app does not connect to anything itself, so tests can pass in
 * test databases (or deliberately broken ones) without starting a server.
 * Background jobs are created here but STARTED by server.js.
 */
function createApp({ redis, db, config = defaultConfig }) {
  const saleService = createSaleService({ db, redis });
  const reservationService = createReservationService({ db, redis });
  const expiryWorker = createExpiryWorker({ db, redis, reservationService, intervalMs: config.sweepIntervalMs });
  const paymentService = createPaymentService({ db, redis, reservationService });
  const reconciler = createReconciler({ db, redis, ensureRedisState: saleService.ensureRedisState, intervalMs: config.reconcileIntervalMs });

  const app = express();
  // Keep the raw bytes too: payment signatures are computed over the exact body.
  app.use(express.json({ limit: '10kb', verify: (req, res, buf) => { req.rawBody = buf; } }));

  app.use(healthRouter({ redis, db }));
  app.use('/api/sales', salesRouter({ saleService, reservationService, redis, config }));
  app.use('/api/reservations', reservationsRouter({ reservationService }));
  app.use('/api/payments', paymentsRouter({ paymentService, redis, webhookSecret: config.paymentWebhookSecret }));
  app.use('/api/admin', adminRouter({ saleService, expiryWorker, reconciler, adminKey: config.adminKey }));

  if (config.enableDevRoutes) {
    app.use('/api/dev', devRouter({ db, redis, saleService, paymentService }));
  }

  // Serve the built React app (client/dist) if it exists: one URL for the whole demo.
  const clientDist = path.join(__dirname, '..', '..', 'client', 'dist');
  if (fs.existsSync(clientDist)) {
    app.use(express.static(clientDist));
    app.get(/^\/(?!api\/|health).*/, (req, res) => res.sendFile(path.join(clientDist, 'index.html')));
  }

  app.use(notFound);
  app.use(errorHandler);

  app.locals.services = { saleService, reservationService, expiryWorker, paymentService, reconciler };
  return app;
}

module.exports = { createApp };
