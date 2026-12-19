const express = require('express');

// Runs a check and reports up/down, never waiting longer than timeoutMs.
async function probe(fn, timeoutMs = 1000) {
  let timer;
  try {
    await Promise.race([
      fn(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
      }),
    ]);
    return 'up';
  } catch {
    return 'down';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * GET /health -> 200 when Redis AND MongoDB answer, otherwise 503.
 * A load balancer uses this to stop sending traffic to a broken instance.
 */
function healthRouter({ redis, db }) {
  const router = express.Router();
  router.get('/health', async (req, res) => {
    const [redisStatus, mongoStatus] = await Promise.all([
      probe(() => redis.ping()),
      probe(() => db.command({ ping: 1 })),
    ]);
    const ok = redisStatus === 'up' && mongoStatus === 'up';
    res.status(ok ? 200 : 503).json({
      status: ok ? 'ok' : 'degraded',
      redis: redisStatus,
      mongo: mongoStatus,
    });
  });
  return router;
}

module.exports = { healthRouter };
