const { z } = require('zod');
const { AppError } = require('../errors');
const { saleKeys } = require('../redis/keys');
const { guardRedis, execResults } = require('../redis/guard');
const { redisTimeToMs } = require('../redis/time');
const { createSaleRepo } = require('../repositories/saleRepo');

/**
 * Body of POST /api/admin/sales.
 * Money is in PAISE (integers): ₹20,000 = 2000000. Floats are never used for money.
 */
const createSaleSchema = z
  .object({
    saleId: z.string().regex(/^[a-z0-9-]{3,64}$/, 'lowercase letters, digits and dashes, 3-64 chars'),
    productName: z.string().min(1).max(200),
    sku: z.string().min(1).max(64),
    originalPrice: z.number().int().positive(),
    discountPct: z.number().int().min(0).max(99),
    totalStock: z.number().int().min(1).max(1_000_000),
    startAt: z.iso.datetime({ offset: true }),
    endAt: z.iso.datetime({ offset: true }),
    holdTtlSec: z.number().int().min(1).max(3600).default(600), // 10 minutes
    maxWaitlist: z.number().int().min(0).max(1_000_000).default(1000),
  })
  .refine((s) => new Date(s.endAt) > new Date(s.startAt), {
    message: 'endAt must be after startAt',
    path: ['endAt'],
  });

/** The fields Redis needs. Times are stored as epoch milliseconds so Lua can compare numbers. */
function toRedisMeta(sale) {
  return {
    saleId: sale._id,
    productName: sale.product.name,
    sku: sale.product.sku,
    originalPrice: sale.originalPrice,
    salePrice: sale.salePrice,
    discountPct: sale.discountPct,
    totalStock: sale.totalStock,
    startAtMs: sale.startAt.getTime(),
    endAtMs: sale.endAt.getTime(),
    holdTtlMs: sale.holdTtlSec * 1000,
    maxWaitlist: sale.maxWaitlist,
  };
}

/**
 * The sale's state, decided by the REDIS clock (one clock shared by every
 * server instance), so "has the sale started?" has the same answer everywhere.
 */
function computeStatus({ nowMs, startAtMs, endAtMs, stock }) {
  if (nowMs < startAtMs) return 'UPCOMING';
  if (nowMs >= endAtMs) return 'ENDED';
  if (stock <= 0) return 'SOLD_OUT';
  return 'ACTIVE';
}

function createSaleService({ db, redis }) {
  const repo = createSaleRepo(db);

  /**
   * Writes a NEW sale into Redis: settings + full stock, wiping any leftover
   * keys from an older sale with the same id. Runs as one MULTI so nobody can
   * see a half-loaded sale.
   */
  async function loadFreshIntoRedis(sale) {
    const k = saleKeys(sale._id);
    await guardRedis(async () =>
      execResults(
        await redis
          .multi()
          .del(k.meta, k.stock, k.holds, k.holdIds, k.waitlist, k.buyers, k.seq)
          .hset(k.meta, toRedisMeta(sale))
          .set(k.stock, sale.totalStock)
          .exec()
      )
    );
  }

  async function createSale(input) {
    const now = new Date();
    const sale = {
      _id: input.saleId,
      product: { name: input.productName, sku: input.sku },
      originalPrice: input.originalPrice,
      discountPct: input.discountPct,
      salePrice: Math.round((input.originalPrice * (100 - input.discountPct)) / 100),
      totalStock: input.totalStock,
      soldCount: 0, // only increased by a confirmed payment (F5)
      confirmedReservationIds: [], // F5: makes the soldCount update idempotent
      startAt: new Date(input.startAt),
      endAt: new Date(input.endAt),
      holdTtlSec: input.holdTtlSec,
      maxWaitlist: input.maxWaitlist,
      createdAt: now,
    };

    // 1) MongoDB first: the durable record, and its unique _id rejects duplicates (409).
    await repo.insert(sale);
    // 2) Then Redis. If Redis is down, undo the MongoDB insert so the two stay in step.
    try {
      await loadFreshIntoRedis(sale);
    } catch (err) {
      await repo.deleteById(sale._id);
      throw err;
    }
    return getSale(sale._id);
  }

  /**
   * GET /api/sales/:saleId. Reads ONLY Redis (one round trip), because thousands
   * of customers refresh this page right before 12:00 and MongoDB should not
   * take that load.
   */
  async function getSale(saleId) {
    const k = saleKeys(saleId);
    const [meta, stockRaw, waitlistLength, time] = await guardRedis(async () =>
      execResults(await redis.multi().hgetall(k.meta).get(k.stock).zcard(k.waitlist).time().exec())
    );

    if (!meta || Object.keys(meta).length === 0) {
      throw new AppError(404, 'SALE_NOT_FOUND', `Sale "${saleId}" not found`);
    }

    const nowMs = redisTimeToMs(time);
    const startAtMs = Number(meta.startAtMs);
    const endAtMs = Number(meta.endAtMs);
    const stock = Number(stockRaw || 0);

    return {
      saleId: meta.saleId,
      product: { name: meta.productName, sku: meta.sku },
      currency: 'INR',
      priceUnit: 'paise',
      originalPrice: Number(meta.originalPrice),
      salePrice: Number(meta.salePrice),
      discountPct: Number(meta.discountPct),
      totalStock: Number(meta.totalStock),
      status: computeStatus({ nowMs, startAtMs, endAtMs, stock }),
      availableStock: stock,
      waitlistLength,
      holdTtlSec: Number(meta.holdTtlMs) / 1000,
      startAt: new Date(startAtMs).toISOString(),
      endAt: new Date(endAtMs).toISOString(),
      // Clients show the countdown from the SERVER's clock, not their own (often wrong) one.
      serverTime: new Date(nowMs).toISOString(),
    };
  }

  /**
   * DISASTER RECOVERY: rebuild one sale's entire Redis state from MongoDB,
   * e.g. after Redis restarted and lost its data.
   *   buyers   <- reservations CONFIRMED
   *   holds    <- reservations RESERVED whose expiry is still in the future
   *   waitlist <- reservations WAITLISTED, in original arrival order
   *   stock    =  totalStock - bought - held
   *   seq      =  highest seq MongoDB has seen (new decisions continue above it)
   * Written in one MULTI, so no request sees a half-rebuilt sale.
   *
   * MongoDB can lag Redis by a moment, so a hold made in the last instant
   * before the crash may be missing. That unit simply returns to stock; the
   * MongoDB sold-count guard still makes an oversell impossible.
   */
  async function rebuildRedisFromMongo(saleId) {
    const sale = await repo.findById(saleId);
    if (!sale) throw new AppError(404, 'SALE_NOT_FOUND', `Sale "${saleId}" not found`);
    const docs = await db.collection('reservations').find({ saleId }).toArray();
    const now = Date.now();

    const buyers = docs.filter((d) => d.status === 'CONFIRMED');
    let holds = docs
      .filter((d) => d.status === 'RESERVED' && d.expiresAt && d.expiresAt.getTime() > now)
      .sort((a, b) => a.lastSeq - b.lastSeq);
    const waitlist = docs.filter((d) => d.status === 'WAITLISTED').sort((a, b) => a.waitlistSeq - b.waitlistSeq);

    const sold = Math.max(buyers.length, sale.soldCount);
    const room = Math.max(0, sale.totalStock - sold);
    if (holds.length > room) {
      // Should not happen; if it does, keep the EARLIEST holds (FCFS) and log it.
      console.error(`[rebuild] ${saleId}: ${holds.length} holds but only ${room} units left; keeping the earliest`);
      holds = holds.slice(0, room);
    }
    const maxSeq = Math.max(0, ...docs.map((d) => d.lastSeq || 0), ...docs.map((d) => d.waitlistSeq || 0));

    const k = saleKeys(saleId);
    const tx = redis
      .multi()
      .del(k.meta, k.stock, k.holds, k.holdIds, k.waitlist, k.buyers, k.seq)
      .hset(k.meta, toRedisMeta(sale))
      .set(k.stock, room - holds.length)
      .set(k.seq, maxSeq);
    for (const h of holds) tx.zadd(k.holds, h.expiresAt.getTime(), h.userId).hset(k.holdIds, h.userId, h.reservationId);
    for (const w of waitlist) tx.zadd(k.waitlist, w.waitlistSeq, w.userId);
    for (const b of buyers) tx.hset(k.buyers, b.userId, b.reservationId);
    await guardRedis(async () => execResults(await tx.exec()));

    return {
      saleId,
      stock: room - holds.length,
      holds: holds.length,
      waitlist: waitlist.length,
      buyers: buyers.length,
      seq: maxSeq,
    };
  }

  /**
   * Boot-time sync for every sale in MongoDB:
   * - Redis state missing (fresh Redis, or Redis lost its data) -> full rebuild from MongoDB.
   * - Redis state present -> refresh the settings only. NEVER touch live stock,
   *   holds or the waitlist of a running sale just because an app server restarted.
   */
  async function syncAllToRedis() {
    const sales = await repo.findAll();
    for (const sale of sales) {
      const k = saleKeys(sale._id);
      const exists = await guardRedis(() => redis.exists(k.meta));
      if (exists) {
        await guardRedis(() => redis.hset(k.meta, toRedisMeta(sale)));
      } else {
        await rebuildRedisFromMongo(sale._id);
      }
    }
    return sales.length;
  }

  return { createSale, getSale, syncAllToRedis, rebuildRedisFromMongo };
}

module.exports = { createSaleService, createSaleSchema, computeStatus };
