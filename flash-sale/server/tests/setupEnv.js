// Tests never touch the real data: a separate MongoDB database and Redis DB index 1.
process.env.MONGO_DB = process.env.TEST_MONGO_DB || 'flashsale_test';
process.env.REDIS_URL = process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379/1';
// Concurrency tests fire many requests per customer per second; the rate
// limiter has its own dedicated test with a low limit.
process.env.RESERVE_RATE_LIMIT = '1000000';
process.env.STATUS_RATE_LIMIT = '1000000';
// The dev demo routes are opt-in (see config.js); dev.test.js exercises them.
process.env.ENABLE_DEV_ROUTES = '1';
