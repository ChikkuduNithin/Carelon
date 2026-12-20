const { ReplyError } = require('ioredis');
const { AppError } = require('../errors');

// Mistakes in OUR code, never a network problem. Calling them "Redis unavailable"
// would hide a bug behind a retry-later message.
const PROGRAMMING_ERRORS = [TypeError, ReferenceError, RangeError, SyntaxError];

const LOG_EVERY_MS = 5000;
let lastLoggedAt = 0;

/** Logs why Redis was treated as unavailable, at most once per 5 s (an outage fails thousands of requests). */
function logUnavailable(err, logger) {
  const now = Date.now();
  if (now - lastLoggedAt < LOG_EVERY_MS) return;
  lastLoggedAt = now;
  logger.error(`[redis] treated as unavailable (503): ${err?.name || 'Error'}: ${err?.message}`);
}

/**
 * Runs a Redis operation and turns "Redis is unreachable" into
 * 503 STORE_UNAVAILABLE: our FAIL CLOSED rule. We never fall back to
 * allocating stock somewhere else while Redis is down.
 *
 * Three kinds of failure, kept apart:
 *  - AppError: ours on purpose (404, 409, ...), passed through.
 *  - ReplyError: Redis answered but rejected the command (a Lua script bug).
 *    Our bug, not an outage: stays a 500.
 *  - TypeError, ReferenceError, ...: a bug in our code. Stays a 500 with its
 *    stack, instead of being disguised as an outage.
 * Anything else (connection closed, timeout, max retries) is an outage: 503,
 * and the real cause is logged so it can be diagnosed.
 */
async function guardRedis(fn, logger = console) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof AppError || err instanceof ReplyError) throw err;
    if (PROGRAMMING_ERRORS.some((E) => err instanceof E)) throw err;
    logUnavailable(err, logger);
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
