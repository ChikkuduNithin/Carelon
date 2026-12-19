const express = require('express');
const defaultConfig = require('./config');
const { healthRouter } = require('./routes/health');
const { salesRouter } = require('./routes/sales');
const { adminRouter } = require('./routes/admin');
const { createSaleService } = require('./services/saleService');
const { createReservationService } = require('./services/reservationService');
const { notFound, errorHandler } = require('./middleware/errorHandler');

/**
 * Builds the Express app from its dependencies.
 * The app does not connect to anything itself, so tests can pass in
 * test databases (or deliberately broken ones) without starting a server.
 */
function createApp({ redis, db, config = defaultConfig }) {
  const saleService = createSaleService({ db, redis });
  const reservationService = createReservationService({ db, redis });

  const app = express();
  app.use(express.json({ limit: '10kb' }));

  app.use(healthRouter({ redis, db }));
  app.use('/api/sales', salesRouter({ saleService, reservationService }));
  app.use('/api/admin', adminRouter({ saleService, adminKey: config.adminKey }));

  app.use(notFound);
  app.use(errorHandler);

  app.locals.services = { saleService, reservationService };
  return app;
}

module.exports = { createApp };
