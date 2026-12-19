const Redis = require('ioredis');
const { registerScripts } = require('../redis/scripts');

/**
 * Creates a Redis client configured to FAIL FAST (our "fail closed" decision).
 *
 * - enableOfflineQueue: false  -> if Redis is down, commands error immediately
 *   instead of piling up in memory and running later (which could allocate
 *   stock long after the customer gave up).
 * - maxRetriesPerRequest: 1    -> a command is not retried forever.
 * - retryStrategy              -> the connection itself keeps reconnecting in
 *   the background, so the app recovers automatically when Redis is back.
 */
function createRedis(url) {
  const redis = new Redis(url, {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 2000,
    retryStrategy: (attempt) => Math.min(attempt * 200, 2000),
  });
  // Log the outage once (not on every reconnect attempt) and log the recovery.
  let down = false;
  redis.on('error', (err) => {
    if (!down) console.warn(`[redis] unavailable: ${err.message}`);
    down = true;
  });
  redis.on('ready', () => {
    if (down) console.warn('[redis] reconnected');
    down = false;
  });
  registerScripts(redis); // reserveUnit / releaseUnit Lua commands
  return redis;
}

async function connectRedis(url) {
  const redis = createRedis(url);
  await redis.connect();
  return redis;
}

module.exports = { createRedis, connectRedis };
