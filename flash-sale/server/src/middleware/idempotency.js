const crypto = require('crypto');
const { AppError } = require('../errors');
const { guardRedis } = require('../redis/guard');

const PROCESSING_TTL_SEC = 60; //   a crashed request frees its key after 60 s
const RESULT_TTL_SEC = 24 * 3600; // replays are answered for 24 h

/**
 * Idempotency-Key support (the Stripe pattern).
 *
 * The client sends a unique key per logical operation. The first request with
 * that key runs; any repeat (network retry, double submit) gets the SAME
 * stored response back without running the operation again.
 *
 *   key unseen          -> mark "processing" (SET NX), run, store the response
 *   key "processing"    -> 409 REQUEST_IN_PROGRESS (a duplicate is running right now)
 *   key "done"          -> replay the stored response (header Idempotent-Replay: true)
 *   same key, new body  -> 422 IDEMPOTENCY_KEY_REUSED (a client bug)
 *   handler fails (5xx) -> key deleted, so a retry can run again
 */
function idempotency({ redis, scope }) {
  return async (req, res, next) => {
    const key = req.get('Idempotency-Key');
    if (!key || key.length > 200) {
      return next(new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header (max 200 chars)'));
    }
    const redisKey = `idem:${scope}:${key}`;
    const bodyHash = crypto.createHash('sha256').update(req.rawBody || '').digest('hex');

    try {
      const claimed = await guardRedis(() =>
        redis.set(redisKey, JSON.stringify({ state: 'processing', bodyHash }), 'EX', PROCESSING_TTL_SEC, 'NX')
      );
      if (!claimed) {
        const saved = JSON.parse((await guardRedis(() => redis.get(redisKey))) || '{}');
        if (saved.bodyHash && saved.bodyHash !== bodyHash) {
          throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used with a different request body');
        }
        if (saved.state === 'done') {
          res.set('Idempotent-Replay', 'true');
          return res.status(saved.status).json(saved.body);
        }
        throw new AppError(409, 'REQUEST_IN_PROGRESS', 'A request with this Idempotency-Key is still being processed');
      }
    } catch (err) {
      return next(err);
    }

    // Capture the response the handler sends, then store it for replays.
    const originalJson = res.json.bind(res);
    res.json = (body) => {
      const save =
        res.statusCode < 500
          ? redis.set(redisKey, JSON.stringify({ state: 'done', bodyHash, status: res.statusCode, body }), 'EX', RESULT_TTL_SEC)
          : redis.del(redisKey);
      save.catch(() => {}); // best effort: worst case a retry runs again, and the handler itself is idempotent
      return originalJson(body);
    };
    return next();
  };
}

module.exports = { idempotency };
