const config = require('./config');
const { connectRedis } = require('./db/redis');
const { connectMongo } = require('./db/mongo');
const { ensureIndexes } = require('./db/indexes');
const { createApp } = require('./app');

async function main() {
  const redis = await connectRedis(config.redisUrl);
  const { client: mongoClient, db } = await connectMongo(config.mongoUri, config.mongoDb);

  await ensureIndexes(db);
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

  // Graceful shutdown: stop taking requests, then close connections.
  const shutdown = (signal) => {
    console.log(`${signal} received, shutting down...`);
    expiryWorker.stop();
    reconciler.stop();
    server.close(async () => {
      await Promise.allSettled([redis.quit(), mongoClient.close()]);
      process.exit(0);
    });
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('Failed to start:', err.message);
  process.exit(1);
});
