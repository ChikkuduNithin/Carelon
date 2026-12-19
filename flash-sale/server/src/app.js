const express = require('express');
const { healthRouter } = require('./routes/health');
const { notFound, errorHandler } = require('./middleware/errorHandler');

/**
 * Builds the Express app from its dependencies.
 * The app does not connect to anything itself, so tests can pass in
 * test databases (or deliberately broken ones) without starting a server.
 */
function createApp({ redis, db }) {
  const app = express();
  app.use(express.json({ limit: '10kb' }));

  app.use(healthRouter({ redis, db }));
  // Feature routes (sales, reservations, payments, admin) are added in F1–F6.

  app.use(notFound);
  app.use(errorHandler);
  return app;
}

module.exports = { createApp };
