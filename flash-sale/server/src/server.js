const config = require('./config');
const { connectRedis } = require('./db/redis');
const { connectMongo } = require('./db/mongo');
const { ensureIndexes } = require('./db/indexes');
const { createApp } = require('./app');

async function main() {
  const redis = await connectRedis(config.redisUrl);
  const { client: mongoClient, db } = await connectMongo(config.mongoUri, config.mongoDb);

  await ensureIndexes(db);
  if (config.enableDevRoutes) {
    console.warn('[config] ENABLE_DEV_ROUTES=1: unauthenticated /api/dev routes are mounted (demo only)');
  }
  const app = createApp({ redis, db });

  // Every sale in MongoDB gets its Redis state: settings refreshed if present,
  // full rebuild from MongoDB if Redis lost it. Live stock is never reset.
  const synced = await app.locals.services.saleService.syncAllToRedis();
  console.log(`Synced ${synced} sale(s) to Redis`);

  // Release unpaid holds every second (safe on every instance at once).
  const { expiryWorker, reconciler } = app.locals.services;
  expiryWorker.start();
  // Repair any Redis/MongoDB drift left by a crash: once now, then every minute.
  await reconciler.tick();
  reconciler.start();

  const server = app.listen(config.port, () => {
    console.log(`Flash sale server listening on http://localhost:${config.port}`);
  });

  // Graceful shutdown: stop taking requests, let in-flight ones finish, then
  // close the stores. The React client polls over HTTP keep-alive, so idle
  // sockets would keep server.close() waiting: close them now, and force-close
  // everything if in-flight requests have not finished within 5 s.
  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received, shutting down...`);
    expiryWorker.stop();
    reconciler.stop();
    server.close(async () => {
      await Promise.allSettled([redis.quit(), mongoClient.close()]);
      process.exit(0);
    });
    server.closeIdleConnections?.();
    setTimeout(() => {
      console.error('Shutdown timed out after 5 s; closing remaining connections');
      server.closeAllConnections?.();
      process.exit(1);
    }, 5000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('Failed to start:', err.message);
  process.exit(1);
});
