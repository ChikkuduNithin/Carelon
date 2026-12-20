/**
 * Unit tests of the three Lua scripts, called directly (no HTTP, no MongoDB).
 * Every return branch is exercised, and the inventory invariant
 * (stock + holds + buyers == totalStock) is checked after every mutation.
 */
const { createTestContext } = require('./helpers/testContext');
const { expectInvariant, readInventory } = require('./helpers/invariant');
const { seedLuaSale, luaFor } = require('./helpers/luaSale');

const SALE = 'lua';
let ctx;
let k;
let lua;
beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(() => ctx.close());

async function seed(opts) {
  await ctx.redis.flushdb();
  k = await seedLuaSale(ctx.redis, SALE, opts);
  lua = luaFor(ctx.redis, k);
}
const inv = () => expectInvariant(ctx.redis, SALE);

describe('reserve.lua', () => {
  test('RESERVED: takes one unit, hold expiry is now + TTL in MILLISECONDS', async () => {
    await seed({ stock: 2, ttlMs: 600_000 });
    const before = Date.now();
    const [outcome, rid, expiresAt, seq] = await lua.reserve('u1', 'r1');
    expect([outcome, rid, seq]).toEqual(['RESERVED', 'r1', 1]);
    // TIME is [seconds, microseconds]; a wrong conversion would be off by 1000x.
    expect(expiresAt - before).toBeGreaterThanOrEqual(599_000);
    expect(expiresAt - before).toBeLessThanOrEqual(601_000);
    expect(await inv()).toMatchObject({ stock: 1, holds: 1 });
  });

  test('ALREADY_RESERVED: a second click returns the same hold and takes nothing', async () => {
    await seed();
    const [, , exp] = await lua.reserve('u1', 'r1');
    // 4th element: the sale's latest decision number, so Node can re-record a hold MongoDB missed.
    expect(await lua.reserve('u1', 'r-other')).toEqual(['ALREADY_RESERVED', 'r1', exp, 1]);
    expect(await inv()).toMatchObject({ stock: 9, holds: 1 });
  });

  test('FAIRNESS: a free unit with people waiting goes to the HEAD of the line, the newcomer queues behind', async () => {
    await seed({ stock: 1 });
    // A repaired / anomalous shape: a unit is free while w1 and w2 are waiting.
    await ctx.redis.zadd(k.waitlist, 1, 'w1', 2, 'w2');
    await ctx.redis.set(k.seq, 2);

    const [outcome, position, seq, promotedUser, promotedRid, expiresAt] = await lua.reserve('late', 'r-late');
    expect([outcome, position, seq, promotedUser, promotedRid]).toEqual(['WAITLISTED', 3, 3, 'w1', 'r-late']);
    expect(expiresAt).toBeGreaterThan(Date.now());
    expect(await ctx.redis.hget(k.holdIds, 'w1')).toBe('r-late');
    expect(await ctx.redis.zrange(k.waitlist, 0, -1)).toEqual(['w2', 'late']);
    expect(await ctx.redis.get(k.stock)).toBe('0');
    expect(await ctx.redis.hget(k.holdIds, 'late')).toBeNull(); // the newcomer did NOT get the unit
    await inv();
  });

  test('HOLD_EXPIRED: an expired (not yet swept) hold is NOT handed back as valid', async () => {
    await seed();
    await lua.reserve('u1', 'r1');
    await ctx.redis.zadd(k.holds, Date.now() - 1, 'u1');
    expect(await lua.reserve('u1', 'r2')).toEqual(['HOLD_EXPIRED']);
    await inv();
  });

  test('WAITLISTED / ALREADY_WAITLISTED: FIFO positions, a repeat keeps its place', async () => {
    await seed({ stock: 1 });
    await lua.reserve('u1');
    expect(await lua.reserve('u2')).toEqual(['WAITLISTED', 1, 2]);
    expect(await lua.reserve('u3')).toEqual(['WAITLISTED', 2, 3]);
    expect(await lua.reserve('u2')).toEqual(['ALREADY_WAITLISTED', 1]);
    expect(await inv()).toMatchObject({ stock: 0, waitlist: 2 });
  });

  test('SOLD_OUT when the waitlist is at its cap (and with a cap of 0)', async () => {
    await seed({ stock: 1, maxWaitlist: 1 });
    await lua.reserve('u1');
    expect((await lua.reserve('u2'))[0]).toBe('WAITLISTED');
    expect(await lua.reserve('u3')).toEqual(['SOLD_OUT']);

    await seed({ stock: 1, maxWaitlist: 0 });
    await lua.reserve('u1');
    expect(await lua.reserve('u2')).toEqual(['SOLD_OUT']);
  });

  test('NOT_STARTED / ENDED: nothing changes outside the sale window', async () => {
    await seed({ startOffsetMs: 60_000 });
    expect((await lua.reserve('u1'))[0]).toBe('NOT_STARTED');
    await seed({ startOffsetMs: -7_200_000, endOffsetMs: -1 });
    expect((await lua.reserve('u1'))[0]).toBe('ENDED');
    expect(await readInventory(ctx.redis, SALE)).toMatchObject({ stock: 10, holds: 0, waitlist: 0 });
  });

  test('ALREADY_PURCHASED for a buyer', async () => {
    await seed();
    await ctx.redis.hset(k.buyers, 'u1', 'r-old');
    expect(await lua.reserve('u1')).toEqual(['ALREADY_PURCHASED']);
  });

  test('SALE_NOT_FOUND when the sale has no Redis state at all', async () => {
    await ctx.redis.flushdb();
    lua = luaFor(ctx.redis, require('../src/redis/keys').saleKeys('ghost'));
    expect(await lua.reserve('u1')).toEqual(['SALE_NOT_FOUND']);
  });

  test('STATE_MISSING (not "sold out") when the stock key is gone, and nothing is written', async () => {
    await seed();
    await ctx.redis.del(k.stock);
    expect(await lua.reserve('u1')).toEqual(['STATE_MISSING']);
    expect(await ctx.redis.zcard(k.waitlist)).toBe(0);
    expect(await ctx.redis.get(k.seq)).toBeNull();
  });

  test('STATE_MISSING when a required setting is missing from meta', async () => {
    await seed();
    await ctx.redis.hdel(k.meta, 'holdTtlMs');
    expect(await lua.reserve('u1')).toEqual(['STATE_MISSING']);
  });
});

describe('release.lua', () => {
  test('RELEASED: back to stock when nobody waits', async () => {
    await seed({ stock: 2 });
    await lua.reserve('u1', 'r1');
    expect((await lua.release('u1', 'r1'))[0]).toBe('RELEASED');
    expect(await inv()).toMatchObject({ stock: 2, holds: 0 });
  });

  test('PROMOTED: straight to the EARLIEST waiter (lowest seq), with a fresh hold', async () => {
    await seed({ stock: 1 });
    await lua.reserve('u1', 'r1');
    await lua.reserve('w1');
    await lua.reserve('w2');
    const [outcome, , promoted, rid, expiresAt] = await lua.release('u1', 'r1', { promotedRid: 'r-w1' });
    expect([outcome, promoted, rid]).toEqual(['PROMOTED', 'w1', 'r-w1']);
    expect(expiresAt).toBeGreaterThan(Date.now() + 590_000);
    expect(await ctx.redis.zrange(k.waitlist, 0, -1)).toEqual(['w2']);
    expect(await inv()).toMatchObject({ stock: 0, holds: 1, waitlist: 1 });
  });

  test('NOOP for a stale/forged reservation id, and on a second release', async () => {
    await seed();
    await lua.reserve('u1', 'r1');
    expect(await lua.release('u1', 'forged')).toEqual(['NOOP']);
    expect((await lua.release('u1', 'r1'))[0]).toBe('RELEASED');
    expect(await lua.release('u1', 'r1')).toEqual(['NOOP']);
    expect(await inv()).toMatchObject({ stock: 10 });
  });

  test('expiredOnly: NOOP for a live hold, RELEASED for an expired one', async () => {
    await seed();
    await lua.reserve('u1', 'r1');
    expect(await lua.release('u1', 'r1', { expiredOnly: true })).toEqual(['NOOP']);
    await ctx.redis.zadd(k.holds, Date.now() - 1, 'u1');
    expect((await lua.release('u1', 'r1', { expiredOnly: true }))[0]).toBe('RELEASED');
    await inv();
  });

  test('after endAt: no promotion, the unit returns to stock', async () => {
    await seed({ stock: 1 });
    await lua.reserve('u1', 'r1');
    await lua.reserve('w1');
    await ctx.redis.hset(k.meta, 'endAtMs', Date.now() - 1);
    expect((await lua.release('u1', 'r1'))[0]).toBe('RELEASED');
    expect(await readInventory(ctx.redis, SALE)).toMatchObject({ stock: 1, holds: 0, waitlist: 1 });
  });

  test('STATE_MISSING (no Lua error, no mutation) when meta or stock is gone', async () => {
    await seed();
    await lua.reserve('u1', 'r1');
    await ctx.redis.del(k.stock);
    expect(await lua.release('u1', 'r1')).toEqual(['STATE_MISSING']);
    expect(await ctx.redis.hget(k.holdIds, 'u1')).toBe('r1'); // untouched

    await ctx.redis.set(k.stock, 9);
    await ctx.redis.del(k.meta);
    expect(await lua.release('u1', 'r1')).toEqual(['STATE_MISSING']);
  });
});

describe('confirm.lua', () => {
  test('CONFIRMED: hold becomes a purchase; stock is not touched', async () => {
    await seed();
    await lua.reserve('u1', 'r1');
    expect((await lua.confirm('u1', 'r1'))[0]).toBe('CONFIRMED');
    expect(await inv()).toMatchObject({ stock: 9, holds: 0, buyers: 1 });
  });

  test('ALREADY_CONFIRMED on a retry of the same reservation', async () => {
    await seed();
    await lua.reserve('u1', 'r1');
    await lua.confirm('u1', 'r1');
    expect(await lua.confirm('u1', 'r1')).toEqual(['ALREADY_CONFIRMED']);
    expect(await inv()).toMatchObject({ buyers: 1 });
  });

  test('EXPIRED when the hold is past its time; NOT_HELD for an unknown/stale id', async () => {
    await seed();
    await lua.reserve('u1', 'r1');
    expect(await lua.confirm('u1', 'wrong')).toEqual(['NOT_HELD']);
    await ctx.redis.zadd(k.holds, Date.now() - 1, 'u1');
    expect(await lua.confirm('u1', 'r1')).toEqual(['EXPIRED']);
    expect(await inv()).toMatchObject({ holds: 1, buyers: 0 });
  });
});

describe('raiseSeqFloor (seq recovery after Redis data loss)', () => {
  test('raises the counter to the floor, never lowers it', async () => {
    await seed();
    await ctx.redis.set(k.seq, 3);
    expect(await ctx.redis.raiseSeqFloor(k.seq, 50)).toBe(1);
    expect(await ctx.redis.get(k.seq)).toBe('50');
    expect(await ctx.redis.raiseSeqFloor(k.seq, 10)).toBe(0);
    expect(await ctx.redis.get(k.seq)).toBe('50');
  });
});
