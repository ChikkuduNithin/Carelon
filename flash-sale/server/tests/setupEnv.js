// Tests never touch the real data: a separate MongoDB database and Redis DB index 1.
process.env.MONGO_DB = process.env.TEST_MONGO_DB || 'flashsale_test';
process.env.REDIS_URL = process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379/1';
