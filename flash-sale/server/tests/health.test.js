const request = require('supertest');
const { MongoClient } = require('mongodb');
const config = require('../src/config');
const { connectRedis, createRedis } = require('../src/db/redis');
const { connectMongo } = require('../src/db/mongo');
const { createApp } = require('../src/app');

describe('GET /health', () => {
  let redis;
  let mongo;

  beforeAll(async () => {
    redis = await connectRedis(config.redisUrl);
    mongo = await connectMongo(config.mongoUri, config.mongoDb);
  });

  afterAll(async () => {
    await redis.quit();
    await mongo.client.close();
  });

  test('200 when Redis and MongoDB are both up', async () => {
    const app = createApp({ redis, db: mongo.db });
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', redis: 'up', mongo: 'up' });
  });

  test('503 when Redis is down (fail closed)', async () => {
    // A client pointing at a port where nothing listens, never connected.
    const deadRedis = createRedis('redis://127.0.0.1:6399/0');
    const app = createApp({ redis: deadRedis, db: mongo.db });
    const res = await request(app).get('/health');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'degraded', redis: 'down', mongo: 'up' });
    deadRedis.disconnect();
  });

  test('503 when MongoDB is down', async () => {
    const deadClient = new MongoClient('mongodb://127.0.0.1:27099', { serverSelectionTimeoutMS: 300 });
    const app = createApp({ redis, db: deadClient.db('x') });
    const res = await request(app).get('/health');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'degraded', redis: 'up', mongo: 'down' });
    await deadClient.close();
  });

  test('unknown API route returns the standard error shape', async () => {
    // (Unknown non-API paths are served the React app when client/dist exists.)
    const app = createApp({ redis, db: mongo.db });
    const res = await request(app).get('/api/nope');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });
});
