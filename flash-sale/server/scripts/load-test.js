/**
 * MULTI-PROCESS LOAD TEST: several real server processes (like several
 * machines behind a load balancer) share one Redis and one MongoDB.
 * N customers hit "Add to Cart" at the same instant, spread round-robin
 * across the servers. Exactly `stock` must win, however many servers there are.
 *
 *   npm run load-test                                  (1000 users, 4 servers, 10 phones)
 *   npm run load-test -- --users 5000 --procs 8 --stock 10
 *
 * Uses the dev database with its own sale id ("load-test"), wiped first.
 * Exit code 0 = PASS, 1 = FAIL.
 */
const { spawn } = require('child_process');
const path = require('path');
const { parseArgs } = require('node:util');
const config = require('../src/config');
const { connectRedis } = require('../src/db/redis');
const { connectMongo } = require('../src/db/mongo');
const { ensureIndexes } = require('../src/db/indexes');
const { createSaleService, createSaleSchema } = require('../src/services/saleService');
const { saleKeys } = require('../src/redis/keys');

const { values: args } = parseArgs({
  options: {
    users: { type: 'string', default: '1000' },
    procs: { type: 'string', default: '4' },
    stock: { type: 'string', default: '10' },
    'base-port': { type: 'string', default: '4101' },
  },
});
const USERS = Number(args.users);
const PROCS = Number(args.procs);
const STOCK = Number(args.stock);
const BASE_PORT = Number(args['base-port']);
const SALE = 'load-test';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitHealthy(port) {
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await fetch(`http://localhost:${port}/health`)).ok) return;
    } catch {
      /* not up yet */
    }
    await sleep(100);
  }
  throw new Error(`server on port ${port} did not become healthy`);
}

async function main() {
  const redis = await connectRedis(config.redisUrl);
  const { client, db } = await connectMongo(config.mongoUri, config.mongoDb);
  const children = [];
  let pass = false;

  try {
    // 1. Fresh sale that opens 4 seconds from now.
    await ensureIndexes(db);
    await redis.del(...Object.values(saleKeys(SALE)));
    await Promise.all([
      db.collection('sales').deleteOne({ _id: SALE }),
      db.collection('reservations').deleteMany({ saleId: SALE }),
      db.collection('orders').deleteMany({ saleId: SALE }),
    ]);
    const startAt = new Date(Date.now() + 4000);
    await createSaleService({ db, redis }).createSale(
      createSaleSchema.parse({
        saleId: SALE, productName: 'Mobile Phone', sku: 'PHONE-001',
        originalPrice: 2_000_000, discountPct: 50, totalStock: STOCK,
        startAt: startAt.toISOString(), endAt: new Date(startAt.getTime() + 3_600_000).toISOString(),
        maxWaitlist: USERS,
      })
    );

    // 2. Start the server processes.
    const ports = Array.from({ length: PROCS }, (_, i) => BASE_PORT + i);
    for (const port of ports) {
      const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
        env: { ...process.env, PORT: String(port) },
        stdio: 'ignore',
      });
      children.push(child);
    }
    await Promise.all(ports.map(waitHealthy));
    console.log(`${PROCS} server processes up on ports ${ports.join(', ')}`);

    // 3. Wait for 12:00, then everybody clicks at once.
    await sleep(Math.max(0, startAt - Date.now()) + 20);
    const t0 = performance.now();
    const results = await Promise.all(
      Array.from({ length: USERS }, async (_, i) => {
        const port = ports[i % PROCS]; // round-robin, like a load balancer
        const t = performance.now();
        const res = await fetch(`http://localhost:${port}/api/sales/${SALE}/reserve`, {
          method: 'POST',
          headers: { Authorization: `Bearer lt${i + 1}` },
        });
        await res.arrayBuffer();
        return { status: res.status, ms: performance.now() - t, port };
      })
    );
    const elapsed = performance.now() - t0;

    // 4. Tally and verify.
    const by = (s) => results.filter((r) => r.status === s).length;
    const winnersByServer = Object.fromEntries(ports.map((p) => [p, results.filter((r) => r.port === p && r.status === 201).length]));
    const lat = results.map((r) => r.ms).sort((a, b) => a - b);
    const pct = (p) => lat[Math.min(lat.length - 1, Math.floor((p / 100) * lat.length))].toFixed(0);

    const k = saleKeys(SALE);
    const [stock, holds, waitlist] = await Promise.all([redis.get(k.stock), redis.zcard(k.holds), redis.zcard(k.waitlist)]);
    const mongoReserved = await db.collection('reservations').countDocuments({ saleId: SALE, status: 'RESERVED' });

    console.log(`\n${USERS} requests in ${elapsed.toFixed(0)} ms (${((USERS / elapsed) * 1000).toFixed(0)} req/s)`);
    console.log(`latency p50 ${pct(50)} ms   p95 ${pct(95)} ms   p99 ${pct(99)} ms`);
    console.log(`201 RESERVED: ${by(201)}   202 WAITLISTED: ${by(202)}   other: ${USERS - by(201) - by(202)}`);
    console.log(`winners per server: ${JSON.stringify(winnersByServer)}`);
    console.log(`Redis: stock=${stock} holds=${holds} waitlist=${waitlist}   MongoDB RESERVED=${mongoReserved}`);

    pass =
      by(201) === STOCK &&
      by(202) === USERS - STOCK &&
      Number(stock) === 0 &&
      holds === STOCK &&
      waitlist === USERS - STOCK &&
      mongoReserved === STOCK;
    console.log(pass ? `\nPASS: exactly ${STOCK} units allocated across ${PROCS} processes` : '\nFAIL');
  } finally {
    children.forEach((c) => c.kill());
    await redis.quit();
    await client.close();
  }
  process.exit(pass ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
