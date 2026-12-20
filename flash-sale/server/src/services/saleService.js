const crypto = require('crypto');
const { z } = require('zod');
const { AppError } = require('../errors');
const { saleKeys } = require('../redis/keys');
const { guardRedis, execResults } = require('../redis/guard');
const { redisTimeToMs } = require('../redis/time');
const { createSaleRepo } = require('../repositories/saleRepo');
const { saleStateUnavailable, missingSaleError } = require('./saleState');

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

/** Members per ZADD/HSET while staging a rebuild: keeps every write small. */
const REBUILD_BATCH = 5000;

/** A crashed rebuilder must not block the sale for long: its lock expires by itself. */
const REBUILD_LOCK_MS = 60_000;
const UNLOCK = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0";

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
    // 2) Then Redis. If that fails, undo BOTH sides. The Redis write may have
    //    been applied even though we got an error (e.g. the connection dropped
    //    before the reply), so delete its keys too; otherwise a "live" sale
    //    would exist in Redis with no MongoDB record behind it.
    try {
      await loadFreshIntoRedis(sale);
    } catch (err) {
      const k = saleKeys(sale._id);
      await Promise.allSettled([
        repo.deleteById(sale._id),
        redis.del(k.meta, k.stock, k.holds, k.holdIds, k.waitlist, k.buyers, k.seq),
      ]);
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

    if (!meta || Object.keys(meta).length === 0) throw await missingSaleError(db, saleId);
    // A missing stock key is lost state, NOT "zero left": never show SOLD_OUT for it.
    if (stockRaw === null) throw saleStateUnavailable();

    const nowMs = redisTimeToMs(time);
    const startAtMs = Number(meta.startAtMs);
    const endAtMs = Number(meta.endAtMs);
    const stock = Number(stockRaw);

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
   * Large collections are staged in batches, then swapped in by one MULTI, so
   * no request sees a half-rebuilt sale.
   *
   * MongoDB can lag Redis by a moment, so a hold made in the last instant
   * before the crash may be missing. That unit simply returns to stock; the
   * MongoDB sold-count guard still makes an oversell impossible.
   */
  async function rebuildUnderLock(saleId, force) {
    const sale = await repo.findById(saleId);
    if (!sale) throw new AppError(404, 'SALE_NOT_FOUND', `Sale "${saleId}" not found`);
    const docs = await db.collection('reservations').find({ saleId }).toArray();
    // "Is this hold still live?" is decided by the REDIS clock, the same clock
    // reserve.lua used to stamp the expiry and the one the sweeper will use.
    const now = redisTimeToMs(await guardRedis(() => redis.time()));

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
    // A plain loop, NOT Math.max(...array): spreading hundreds of thousands of
    // arguments (maxWaitlist allows 1,000,000) overflows the call stack.
    let maxSeq = 0;
    for (const d of docs) {
      if ((d.lastSeq || 0) > maxSeq) maxSeq = d.lastSeq;
      if ((d.waitlistSeq || 0) > maxSeq) maxSeq = d.waitlistSeq;
    }

    // The collections can be huge (a waitlist of up to 1,000,000), and one giant
    // MULTI is a single multi-megabyte write that can stall. So they are first
    // written into private STAGING keys in small batches; nobody reads those.
    // Then ONE atomic script swaps them in with RENAME, so no request ever sees a
    // half-rebuilt sale. Staging keys keep the {saleId} hash tag (same cluster
    // slot) and carry a TTL so a crashed rebuild leaves nothing behind for long.
    const k = saleKeys(saleId);
    const runId = crypto.randomUUID();
    const staged = {
      holds: { key: `${k.holds}:rebuild:${runId}`, add: 'zadd', pairs: holds.map((h) => [h.expiresAt.getTime(), h.userId]) },
      holdIds: { key: `${k.holdIds}:rebuild:${runId}`, add: 'hset', pairs: holds.map((h) => [h.userId, h.reservationId]) },
      waitlist: { key: `${k.waitlist}:rebuild:${runId}`, add: 'zadd', pairs: waitlist.map((w) => [w.waitlistSeq, w.userId]) },
      buyers: { key: `${k.buyers}:rebuild:${runId}`, add: 'hset', pairs: buyers.map((b) => [b.userId, b.reservationId]) },
    };
    const stagingKeys = Object.values(staged).map((s) => s.key);

    try {
      for (const { key, add, pairs } of Object.values(staged)) {
        for (let i = 0; i < pairs.length; i += REBUILD_BATCH) {
          const args = pairs.slice(i, i + REBUILD_BATCH).flat();
          await guardRedis(async () => execResults(await redis.pipeline()[add](key, ...args).pexpire(key, 600_000).exec()));
        }
      }

      // ONE atomic script, conditional unless `force`: see rebuild-swap.lua.
      const swapped = await guardRedis(() =>
        redis.swapRebuilt(
          k.meta, k.stock, k.holds, k.holdIds, k.waitlist, k.buyers, k.seq,
          staged.holds.key, staged.holdIds.key, staged.waitlist.key, staged.buyers.key,
          force ? '1' : '0', room - holds.length, maxSeq,
          ...Object.entries(toRedisMeta(sale)).flat()
        )
      );
      if (!swapped) {
        await redis.del(...stagingKeys).catch(() => {});
        return { saleId, skipped: true };
      }
    } catch (err) {
      await redis.del(...stagingKeys).catch(() => {});
      throw err;
    }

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
   * Rebuilds a sale's Redis state from MongoDB, one server at a time.
   *
   * - A per-sale lock (SET NX with an expiry, released only by its owner) keeps two
   *   servers from staging the same rebuild at once: the loser gets 409.
   * - Without `force` the rebuild only runs while the sale's state is INCOMPLETE,
   *   and the final swap re-checks that atomically (rebuild-swap.lua), so a rebuild
   *   can never wipe a sale that came back to life in the meantime.
   * - `force` (operator only) overwrites a complete sale: use it on a stopped sale.
   */
  async function rebuildRedisFromMongo(saleId, { force = false } = {}) {
    const k = saleKeys(saleId);
    const token = crypto.randomUUID();
    const locked = await guardRedis(() => redis.set(k.rebuildLock, token, 'PX', REBUILD_LOCK_MS, 'NX'));
    if (!locked) throw new AppError(409, 'REBUILD_IN_PROGRESS', 'Another server is already rebuilding this sale');
    try {
      // Checked AFTER taking the lock: whoever held it before us may have finished.
      if (!force && (await guardRedis(() => redis.exists(k.meta, k.stock))) === 2) return { saleId, skipped: true };
      return await rebuildUnderLock(saleId, force);
    } finally {
      await redis.eval(UNLOCK, 1, k.rebuildLock, token).catch(() => {}); // expires on its own if this fails
    }
  }

  /** Highest decision seq MongoDB has recorded for a sale (0 if none). */
  async function maxSeqInMongo(saleId) {
    const top = await db
      .collection('reservations')
      .find({ saleId }, { projection: { lastSeq: 1 } })
      .sort({ lastSeq: -1 })
      .limit(1)
      .toArray();
    return top[0]?.lastSeq || 0;
  }

  /**
   * Heals one sale's Redis state; used at boot and by the reconciler.
   * - meta or stock missing (fresh Redis, eviction, lost data) -> full rebuild from MongoDB.
   * - state present -> refresh settings and make sure Redis's seq counter is not
   *   BEHIND MongoDB (possible after an AOF restart that lost the last second).
   *   NEVER touch live stock, holds or the waitlist of a running sale.
   * Returns true if a full rebuild was needed.
   */
  async function ensureRedisState(saleId) {
    const k = saleKeys(saleId);
    const present = await guardRedis(() => redis.exists(k.meta, k.stock));
    if (present < 2) {
      try {
        const r = await rebuildRedisFromMongo(saleId);
        return !r.skipped;
      } catch (err) {
        if (err.code === 'REBUILD_IN_PROGRESS') return false; // another server is on it
        throw err;
      }
    }
    const sale = await repo.findById(saleId);
    const floor = await maxSeqInMongo(saleId);
    await guardRedis(async () => {
      await redis.hset(k.meta, toRedisMeta(sale));
      await redis.raiseSeqFloor(k.seq, floor);
    });
    return false;
  }

  /** Boot-time sync for every sale in MongoDB. */
  async function syncAllToRedis() {
    const sales = await repo.findAll();
    for (const sale of sales) await ensureRedisState(sale._id);
    return sales.length;
  }

  return { createSale, getSale, syncAllToRedis, ensureRedisState, rebuildRedisFromMongo };
}

module.exports = { createSaleService, createSaleSchema, computeStatus };
