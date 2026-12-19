const { AppError } = require('../errors');
const { guardRedis, execResults } = require('../redis/guard');

/**
 * Per-customer rate limit: at most `limit` requests per second per scope.
 * Fixed one-second windows counted in Redis, so the limit holds across ALL
 * server instances (an in-memory counter would only see one server's traffic).
 *
 * Stops bots and button-mashers from flooding the reserve endpoint. Their
 * extra clicks gain nothing anyway (reserve is idempotent per customer).
 */
function rateLimit({ redis, scope, limit }) {
  return async (req, res, next) => {
    try {
      const second = Math.floor(Date.now() / 1000);
      const key = `rl:${scope}:${req.userId}:${second}`;
      const [count] = await guardRedis(async () =>
        execResults(await redis.multi().incr(key).expire(key, 2).exec())
      );
      if (count > limit) {
        res.set('Retry-After', '1');
        throw new AppError(429, 'RATE_LIMITED', `Too many requests: max ${limit} per second`);
      }
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

module.exports = { rateLimit };
