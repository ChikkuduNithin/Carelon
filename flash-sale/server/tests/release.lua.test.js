/**
 * Direct tests of release.lua (wired to endpoints in F4; used for compensation in F2).
 */
const { createTestContext, saleBody } = require('./helpers/testContext');
const { expectInvariant, readInventory } = require('./helpers/invariant');
const { saleKeys } = require('../src/redis/keys');

const SALE = 'diwali-test';
let ctx;
beforeAll(async () => {
  ctx = await createTestContext();
});
beforeEach(() => ctx.reset());
afterAll(() => ctx.close());

const k = saleKeys(SALE);
const { createSaleSchema } = require('../src/services/saleService');
const setup = (overrides) => ctx.services.saleService.createSale(createSaleSchema.parse(saleBody(overrides)));
const reserve = (u) => ctx.services.reservationService.reserve(SALE, u);
const release = (u, rid) => ctx.services.reservationService.releaseHold(SALE, u, rid);

test('no waitlist: the unit goes back to stock', async () => {
  await setup({ totalStock: 2 });
  const { body } = await reserve('u1');
  const r = await release('u1', body.reservationId);
  expect(r.outcome).toBe('RELEASED');
  expect(await expectInvariant(ctx.redis, SALE)).toMatchObject({ stock: 2, holds: 0 });
});

test('waitlist exists: the unit goes straight to waitlist #1 (FIFO), stock stays 0', async () => {
  await setup({ totalStock: 1 });
  const { body } = await reserve('u1');
  await reserve('u2'); // waitlist #1
  await reserve('u3'); // waitlist #2

  const r = await release('u1', body.reservationId);
  expect(r).toMatchObject({ outcome: 'PROMOTED', promotedUserId: 'u2' });

  expect(await expectInvariant(ctx.redis, SALE)).toMatchObject({ stock: 0, holds: 1, waitlist: 1 });
  expect(await ctx.redis.hget(k.holdIds, 'u2')).toBe(r.promotedReservationId);
  // u3 moved up to position 1.
  expect((await reserve('u3')).body).toEqual({ status: 'WAITLISTED', position: 1 });
  // MongoDB recorded the promotion with a fresh 10-minute hold.
  const doc = await ctx.db.collection('reservations').findOne({ userId: 'u2' });
  expect(doc).toMatchObject({ status: 'RESERVED', reservationId: r.promotedReservationId });
  expect(doc.expiresAt.getTime() - Date.now()).toBeGreaterThan(590_000);
});

test('releasing twice, or with a wrong reservation id, does nothing', async () => {
  await setup({ totalStock: 1 });
  const { body } = await reserve('u1');

  expect((await release('u1', 'not-the-right-id')).outcome).toBe('NOOP');
  expect((await release('u1', body.reservationId)).outcome).toBe('RELEASED');
  expect((await release('u1', body.reservationId)).outcome).toBe('NOOP');
  expect(await expectInvariant(ctx.redis, SALE)).toMatchObject({ stock: 1, holds: 0 });
});

test('after the sale ends, a released unit is NOT promoted (it returns to stock)', async () => {
  await setup({ totalStock: 1 });
  const { body } = await reserve('u1');
  await reserve('u2');
  await ctx.redis.hset(k.meta, 'endAtMs', Date.now() - 1000); // sale just ended

  const r = await release('u1', body.reservationId);
  expect(r.outcome).toBe('RELEASED');
  expect(await readInventory(ctx.redis, SALE)).toMatchObject({ stock: 1, holds: 0, waitlist: 1 });
});
