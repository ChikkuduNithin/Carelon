const { ReplyError } = require('ioredis');
const { AppError } = require('../errors');

/**
 * Runs a Redis operation and turns "Redis is unreachable" into
 * 503 STORE_UNAVAILABLE: our FAIL CLOSED rule. We never fall back to
 * allocating stock somewhere else while Redis is down.
 *
 * A ReplyError means Redis answered but rejected the command (e.g. a bug in a
 * Lua script). That is our bug, not an outage, so it stays a 500.
 */
async function guardRedis(fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof AppError || err instanceof ReplyError) throw err;
    throw new AppError(503, 'STORE_UNAVAILABLE', 'Inventory service is temporarily unavailable. Please retry.');
  }
}

/** MULTI/EXEC returns [[err, result], ...]; throw the first error, else return the results. */
function execResults(results) {
  return results.map(([err, value]) => {
    if (err) throw err;
    return value;
  });
}

module.exports = { guardRedis, execResults };
