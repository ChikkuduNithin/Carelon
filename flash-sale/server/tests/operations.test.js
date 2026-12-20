/**
 * Phase 3 audit fixes: operational safety.
 *   B4  production-safe configuration (opt-in dev routes, no default secrets)
 *   H5  the reconciler never runs two passes at once
 *   H6  guardRedis tells outages from bugs, and logs the cause
 * No Redis or MongoDB needed: everything here is injected.
 */
const { ReplyError } = require('ioredis');
const { buildConfig } = require('../src/config');
const { guardRedis } = require('../src/redis/guard');
const { createReconciler } = require('../src/services/reconciler');
const { AppError } = require('../src/errors');

describe('B4: configuration', () => {
  test('dev routes are OFF by default and only ON when explicitly requested', () => {
    expect(buildConfig({}).enableDevRoutes).toBe(false);
    expect(buildConfig({ ENABLE_DEV_ROUTES: '0' }).enableDevRoutes).toBe(false);
    expect(buildConfig({ ENABLE_DEV_ROUTES: '1' }).enableDevRoutes).toBe(true);
  });

  test('production can never enable dev routes, even when asked', () => {
    const strong = { NODE_ENV: 'production', ADMIN_KEY: 'a'.repeat(24), PAYMENT_WEBHOOK_SECRET: 'b'.repeat(24) };
    expect(buildConfig({ ...strong, ENABLE_DEV_ROUTES: '1' }).enableDevRoutes).toBe(false);
  });

  test('production refuses to boot with the public default secrets, naming each problem', () => {
    expect(() => buildConfig({ NODE_ENV: 'production' })).toThrow(/ADMIN_KEY is unset.*PAYMENT_WEBHOOK_SECRET is unset/);
    expect(() => buildConfig({ NODE_ENV: 'production', ADMIN_KEY: 'dev-admin-key', PAYMENT_WEBHOOK_SECRET: 'x'.repeat(30) })).toThrow(/ADMIN_KEY is unset/);
  });

  test('production refuses short secrets', () => {
    expect(() => buildConfig({ NODE_ENV: 'production', ADMIN_KEY: 'short', PAYMENT_WEBHOOK_SECRET: 'b'.repeat(24) })).toThrow(/ADMIN_KEY must be at least 16/);
  });

  test('production with real secrets boots; development keeps its convenient defaults', () => {
    expect(buildConfig({ NODE_ENV: 'production', ADMIN_KEY: 'a'.repeat(24), PAYMENT_WEBHOOK_SECRET: 'b'.repeat(24) }).adminKey).toBe('a'.repeat(24));
    expect(buildConfig({}).adminKey).toBe('dev-admin-key');
  });
});

describe('H5: reconciler re-entrancy', () => {
  test('a tick that starts while the previous pass is still running does nothing', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    let listings = 0;
    const db = {
      collection: () => ({
        find: () => ({ toArray: async () => { listings += 1; await gate; return []; } }),
      }),
    };
    const r = createReconciler({ db, redis: {}, logger: { log() {}, error() {} } });

    const first = r.tick();
    await r.tick(); // overlapped: returns at once without touching the stores
    await r.tick();
    expect(listings).toBe(1);
    release();
    await first;
    expect(listings).toBe(1); // only ONE pass ever touched the stores

    await r.tick(); // and the guard is released afterwards
    expect(listings).toBe(2);
  });

  test('a failing pass releases the guard, so the next tick can run', async () => {
    let calls = 0;
    const db = { collection: () => ({ find: () => ({ toArray: async () => { calls += 1; throw new Error('MongoDB down'); } }) }) };
    const errors = [];
    const r = createReconciler({ db, redis: {}, logger: { log() {}, error: (m) => errors.push(m) } });
    await r.tick();
    await r.tick();
    expect(calls).toBe(2);
    expect(errors).toHaveLength(2);
  });
});

describe('H6: guardRedis', () => {
  const logs = () => {
    const lines = [];
    return { lines, logger: { error: (m) => lines.push(m) } };
  };

  test('an outage becomes 503 STORE_UNAVAILABLE and the real cause is logged', async () => {
    const { lines, logger } = logs();
    await expect(guardRedis(async () => { throw new Error('Connection is closed.'); }, logger)).rejects.toMatchObject({
      status: 503,
      code: 'STORE_UNAVAILABLE',
    });
    expect(lines.join('\n')).toMatch(/Connection is closed/);
  });

  test('a bug in our code stays a TypeError (a 500 with a stack), never disguised as an outage', async () => {
    const { lines, logger } = logs();
    await expect(guardRedis(async () => { const x = undefined; return x.boom; }, logger)).rejects.toBeInstanceOf(TypeError);
    expect(lines).toHaveLength(0);
  });

  test('a Lua / command rejection (ReplyError) and our own AppErrors pass through unchanged', async () => {
    const reply = new ReplyError('ERR something in the script');
    await expect(guardRedis(async () => { throw reply; })).rejects.toBe(reply);
    const app = new AppError(404, 'SALE_NOT_FOUND', 'nope');
    await expect(guardRedis(async () => { throw app; })).rejects.toBe(app);
  });

  test('an outage that fails thousands of requests is logged once, not thousands of times', async () => {
    const { lines, logger } = logs();
    jest.spyOn(Date, 'now').mockReturnValue(10_000_000_000_000); // far past any earlier log
    await Promise.allSettled(Array.from({ length: 200 }, () => guardRedis(async () => { throw new Error('ECONNREFUSED'); }, logger)));
    expect(lines).toHaveLength(1);
    jest.restoreAllMocks();
  });
});
