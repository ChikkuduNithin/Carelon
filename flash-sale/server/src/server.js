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

  // Make sure every sale in MongoDB has its settings in Redis (never resets live stock).
  const synced = await app.locals.services.saleService.syncAllToRedis();
  console.log(`Synced ${synced} sale(s) to Redis`);

  const server = app.listen(config.port, () => {
    console.log(`Flash sale server listening on http://localhost:${config.port}`);
  });

  // Graceful shutdown: stop taking requests, then close connections.
  const shutdown = (signal) => {
    console.log(`${signal} received, shutting down...`);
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
