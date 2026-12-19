# Diwali flash sale: real-time inventory allocation

10 phones at ₹10,000 (50% off ₹20,000). At exactly 12:00, 20 customers press **Add to cart** at the same instant.
This system decides who gets the phones, never sells more than 10, and passes unpaid phones to the next person in line.

**Stack:** Node.js + Express, Redis (atomic Lua scripts), MongoDB (native driver), React (Vite). Tests: Jest + Supertest, Vitest.

---

## The six questions, answered

| Question | Answer |
|---|---|
| **1. Which 10 customers get the phones?** | The first 10 requests to **reach the server** (first come, first served). Redis runs one allocation script at a time, so "simultaneous" requests get a strict order, and each is stamped with an arrival number (`seq`) as an audit trail. We guarantee order of *server arrival*, not of *click*: network jitter decides millisecond races, and no server can know true click order without trusting client clocks. |
| **2. What happens when all 20 click at once?** | All 20 run `reserve.lua`. The first 10 find stock and get a **10-minute hold** (`201 RESERVED`). The other 10 join a **FIFO waitlist** and get their position (`202 WAITLISTED`, positions 1–10). |
| **3. How do we ensure only 10 are allocated?** | The check ("stock > 0?") and the decrement happen **inside one Lua script**, which Redis executes atomically. There is no gap between them for another request to slip through. A second barrier sits in MongoDB: a payment is only recorded if `soldCount < totalStock`, enforced by a single atomic update. |
| **4. How do we prevent two customers getting the same unit?** | Units are interchangeable, so a unit is a *count*; it can only be decremented once. Each hold is keyed by customer and carries a unique `reservationId`. Release and payment must present that id, so a stale or replayed request cannot touch someone else's unit. Unique MongoDB indexes (`saleId+userId`, `reservationId`, `paymentRef`) make duplicates impossible at the storage level. |
| **5. Customer adds to cart but does not pay?** | The hold expires after 10 minutes. A sweeper checks every second and runs `release.lua`, which gives the phone **directly to waitlist #1** in the same atomic step, with a fresh 10-minute hold. If nobody is waiting, the phone returns to stock. Payment failure and "remove from cart" take the same path. |
| **6. Thousands of customers at once?** | Stateless Express servers scale horizontally behind a load balancer; Redis serializes allocation across all of them. Once stock is gone, requests are answered from memory without touching stock. A per-customer rate limit (in Redis, so it holds across servers) and a waitlist cap bound the load. **Measured:** 1,000 users on 4 server processes and 5,000 users on 8 processes, with exactly 10 winners each time (`npm run load-test`). |

---

## Run it

Prerequisites: Node 20+, Docker (for Redis), MongoDB on `127.0.0.1:27017`.

```bash
docker compose up -d redis          # Redis 7 with AOF persistence

cd server
npm install
npm run seed -- --reset --start-in 30   # the Diwali sale, opening in 30 s
npm start                               # http://localhost:4000

cd ../client
npm install
npm run dev                             # http://localhost:5173  (proxies /api to :4000)
#   or: npm run build  -> the server then serves the app at http://localhost:4000
```

In the app: **Send 20 clicks** shows the 10/10 split; pick a customer under **Your cart** to pay, fail a payment or remove the phone,
and watch the lamps and the line update. Restart with a **20-second hold** to see expiry and promotion within a minute.

Command-line demos (server running):

```bash
npm run demo                                          # 20 customers click at once, prints a table
node scripts/mock-gateway.js pay  <reservationId>     # signed "payment succeeded" callback
node scripts/mock-gateway.js fail <reservationId>     # signed "payment failed" callback
npm run load-test -- --users 1000 --procs 4           # multi-process proof, exits 1 on failure
```

Tests: `cd server && npm test` (128 tests, needs Redis + MongoDB; uses Redis DB 1 and the `flashsale_test` database),
`cd client && npm test`.

---

## Architecture

```
 Browser (React)                                   Payment gateway (mock, HMAC-signed)
      │                                                     │
      ▼                                                     ▼
 ┌──────────────────── N stateless Express servers ─────────────────────┐
 │ routes → middleware (auth, rate limit, validation, idempotency, HMAC) │
 │        → services (sale, reservation, payment)                        │
 │ background: expiry sweeper (1 s), reconciler (60 s)                   │
 └───────────────┬──────────────────────────────────────┬────────────────┘
       1. DECIDE │ atomic Lua                  2. RECORD │ idempotent writes
                 ▼                                       ▼
      ┌─────────────────────┐                ┌──────────────────────────┐
      │ Redis               │                │ MongoDB                  │
      │ live truth: stock,  │  rebuild ◄──── │ durable truth: sales,    │
      │ holds, waitlist,    │                │ reservations, orders,    │
      │ buyers, arrival seq │                │ soldCount guard          │
      └─────────────────────┘                └──────────────────────────┘
```

**Who is the source of truth?**
- **Redis** is the source of truth for **live allocation**: stock left, who holds a unit right now, and the order of the waitlist. One single-threaded executor gives one global order with no locks.
- **MongoDB** is the source of truth for **money and ownership**: orders and the sold count. It is durable, and its `soldCount < totalStock` guard is the last line of defence against overselling, even if Redis lost data.

**Why no MongoDB transactions?** The local MongoDB is a standalone server, and standalone servers cannot run multi-document transactions. Every write is therefore a **single-document atomic operation**, every step is **idempotent**, and a **reconciler** repairs any drift a crash leaves behind. In production I would run a replica set, but the design does not depend on one.

### Request lifecycle

1. **Scheduled:** an admin creates the sale (`POST /api/admin/sales`). MongoDB gets the record; Redis gets the settings and `stock = 10`.
2. **Goes live:** there is no cron flag. Every request compares **Redis's clock** (`TIME`) to `startAt`, so all servers agree on 12:00:00.000. Before that: `403 SALE_NOT_STARTED`, and nothing is queued, so clicking early gains nothing.
3. **Clicks arrive:** auth (dev stub) → rate limit → `reserve.lua`.
4. **Atomic decision:** sale window → already bought? → already holding (return the same hold)? → already waiting (return position)? → take a unit, or join the waitlist.
5. **Recorded:** MongoDB upsert. If that write fails, the Redis hold is **undone** (compensation) and the customer gets `503`, so nothing is held for someone with no durable record.
6. **Winners** get `201` with `reservationId` and `expiresAt`. **The rest** get `202` with their position, and **poll** `GET /reservations/me`.
7. **Payment:** the gateway calls `/api/payments/confirm` (HMAC-signed, Idempotency-Key). `confirm.lua` turns the hold into a purchase only if it has not expired; MongoDB's guarded update increments `soldCount`; the order is inserted (unique per reservation).
8. **Expiry / failure / cancel:** `release.lua` hands the unit to waitlist #1 in the same atomic step, or returns it to stock.

---

## Data model

### Redis (all keys of a sale share the `{saleId}` hash tag, so they live on one Redis Cluster slot, which Lua requires)

| Key | Type | Holds |
|---|---|---|
| `sale:{id}:meta` | hash | start/end (epoch ms), hold TTL, total stock, prices, waitlist cap |
| `sale:{id}:stock` | string | units free right now |
| `sale:{id}:holds` | sorted set | customer → hold expiry (ms); the sweeper scans scores below *now* |
| `sale:{id}:holdIds` | hash | customer → current reservationId |
| `sale:{id}:waitlist` | sorted set | customer → arrival seq (FIFO, O(log n) position lookup) |
| `sale:{id}:buyers` | hash | customer → paid reservationId (one per customer; recognises retries) |
| `sale:{id}:seq` | counter | arrival numbers / version of every decision |
| `idem:{scope}:{key}` | string, 24 h | stored response for an Idempotency-Key |
| `rl:{scope}:{user}:{sec}` | counter, 2 s | per-customer rate limit window |

**Invariant, checked in tests after every operation:** `stock + holds + buyers == totalStock`, and nobody waits while stock > 0.

### MongoDB

| Collection | Key fields | Indexes |
|---|---|---|
| `sales` | `_id` (saleId), prices in **paise** (integers, never floats), `totalStock`, `soldCount`, `confirmedReservationIds` (≤ 10), `startAt`, `endAt`, `holdTtlSec` | `_id` |
| `reservations` | one per (sale, customer): `status` (RESERVED, WAITLISTED, CONFIRMED, EXPIRED, PAYMENT_FAILED, CANCELLED), `reservationId`, `expiresAt`, `waitlistSeq`, `lastSeq`, `orderId` | **unique** `saleId+userId`, **unique** `reservationId`, `saleId+status+expiresAt`, `saleId+status+waitlistSeq` |
| `orders` | `reservationId`, `paymentRef`, `amount`, `status` (CONFIRMED, REFUND_REQUIRED) | **unique** `reservationId`, **unique** `paymentRef` |

**Out-of-order writes:** every Redis decision carries a `seq` that only increases. MongoDB applies a write only if its `seq` is higher than the stored `lastSeq`, so a late "waitlisted" write can never overwrite a newer "promoted to reserved" state.

---

## API

Errors always look like `{ "error": { "code", "message", "details?" } }`.
Auth: customers send `Authorization: Bearer <userId>` (a **dev stub** standing in for JWT verification); admins send `X-Admin-Key`; the gateway sends `X-Payment-Timestamp` (unix seconds) and `X-Payment-Signature` = HMAC-SHA256 of `"<timestamp>.<raw body>"`. Callbacks more than 5 minutes old are rejected (`401 SIGNATURE_EXPIRED`), so a captured callback cannot be replayed later.

| Method & path | Auth | Purpose | Success | Errors |
|---|---|---|---|---|
| `GET /api/sales/:saleId` | public | sale info, status (`UPCOMING`, `ACTIVE`, `SOLD_OUT`, `ENDED`), stock, server time | 200 | 404 unknown sale · 503 `SALE_STATE_UNAVAILABLE` (live state missing; retry) |
| `POST /api/sales/:saleId/reserve` | customer | add to cart | 201 reserved · 200 already reserved · 202 waitlisted + position | 403 not started · 410 ended · 409 already purchased / sold out (waitlist full) / `HOLD_EXPIRED` (being passed on; retry) · 429 · 503 |
| `GET /api/sales/:saleId/reservations/me` | customer | my status (polled by waitlisted customers) | 200 | 404 · 429 |
| `DELETE /api/reservations/:reservationId` | customer (owner) | remove from cart | 200 `{released}` (idempotent) | 403 · 404 |
| `POST /api/payments/confirm` | gateway HMAC + Idempotency-Key | payment succeeded | 200 `{orderId}` | 400 amount mismatch · 401 bad or expired signature · 404 · 409 `DUPLICATE_PAYMENT` (reservation already paid by another payment; refund) / sold-count guard · 410 expired (refund) · 422 key reused |
| `POST /api/payments/failure` | gateway HMAC + Idempotency-Key | payment failed → release | 200 `{released, promotedUserId?}` | 404 · 409 already paid |
| `POST /api/admin/sales` | admin | schedule a sale | 201 | 400 · 409 exists |
| `POST /api/admin/sales/:id/release-expired` | admin | run the expiry sweep now | 200 `{released, promoted}` | 404 |
| `POST /api/admin/sales/:id/rebuild-cache` | admin | rebuild Redis from MongoDB | 200 summary | 404 |
| `POST /api/admin/sales/:id/reconcile` | admin | repair Redis/MongoDB drift now | 200 summary | 404 |
| `GET /health` | public | Redis + MongoDB reachability | 200 | 503 |
| `/api/dev/*` | — | board, reset, simulated payment for the React demo. **Not mounted in production.** | | |

---

## Failure handling

| What fails | What happens | Why |
|---|---|---|
| **Redis down** | `503 STORE_UNAVAILABLE`; no fallback allocation. The client library does not queue commands while disconnected and reconnects automatically. | **Fail closed.** Two allocators that can disagree is how overselling happens. For 10 phones, a minute of "try again" beats one oversold phone. |
| **MongoDB down at reserve** | The Redis hold is released (compensation); `503 DB_UNAVAILABLE`. | Never hold a unit for someone with no durable record. |
| **Crash between Redis and MongoDB** | Payment: the gateway retries and every step is idempotent. Holds and waitlist: the reconciler (boot + every 60 s) writes what is missing, with a 30 s grace period for in-flight writes. | No transactions available, so correctness comes from idempotency plus repair. |
| **Redis loses its data** | On boot, or via `rebuild-cache`: stock, holds, waitlist (original order) and buyers are rebuilt from MongoDB. AOF (`everysec`) limits loss to about 1 s. | A hold made in the last second might be missing; that unit returns to stock. The MongoDB sold-count guard still blocks any oversell. |
| **Payment arrives after the hold expired** | `410 RESERVATION_EXPIRED`, an order marked `REFUND_REQUIRED`, and the unit goes to waitlist #1 at once. | The 10-minute promise to the next customer is kept. A checkout-time hold extension would reduce this; it is deliberately left out of v1. |
| **Duplicate clicks or retries** | Reserve: the same hold is returned. Payment: Idempotency-Key replay plus unique indexes. Release: the `reservationId` must match. | Every operation is safe to repeat. |
| **Redis loses only SOME keys** (for example the stock key) | The scripts check that every key they need exists **before changing anything** and answer STATE_MISSING; the API returns `503 SALE_STATE_UNAVAILABLE`. The reconciler (and boot) rebuild the sale from MongoDB. | A missing stock key read as 0 would silently waitlist everybody. Refusing is safe; guessing is not. |
| **Redis restarts behind MongoDB** (AOF lost the last second) | Boot and the reconciler raise the Redis arrival counter to at least the highest `lastSeq` in MongoDB. | Otherwise new writes would carry lower numbers than old ones and MongoDB would ignore them as stale. |
| **Redis memory full** | `maxmemory-policy noeviction`: Redis refuses writes, the API fails closed with 503. | Eviction would silently delete stock or hold keys. |
| **MongoDB down while carts expire** | The sweeper keeps the last known list of sales and keeps releasing (expiry is Redis-only work). | A database outage must not freeze phones in abandoned carts. |
| **Two different payments for one reservation** | The first wins; the second gets `409 DUPLICATE_PAYMENT` with `refund: true`. One order, `soldCount` +1. | The unique index on `reservationId` decides; the loser is never reported as success. |
| **Server restart** | Servers are stateless; holds live in Redis; the sweeper resumes. Several servers can sweep at once safely, because expiry is re-checked inside Lua. | |

---

## How we know overselling is impossible

- **Concurrency tests:** 20, 200 and 1,000 simultaneous customers always produce exactly 10 holds; the same customer clicking 50 times gets one hold.
- **Fuzz test:** 2,000 random concurrent operations (reserve, pay, failed payment, cancel, forced expiry, duplicate payment, forged release). After every round it checks the Redis invariant, `soldCount ≤ 10`, Redis and MongoDB agreeing on the number sold, and finally that the reconciler finds **nothing** to repair. Seeded and replayable (`FUZZ_SEED=42 npx jest fuzz`).
- **Negative control:** a naive "read stock, check, write stock − 1" implementation run under the same load **does** oversell. That proves the tests are able to catch the bug.
- **Multi-process load test:** real server processes behind round-robin share Redis and MongoDB; the winners are spread across processes and still total exactly 10.
- **Database-level guards:** the MongoDB `soldCount < totalStock` guard and the unique indexes hold even if application code is wrong. A dedicated test simulates Redis wrongly allowing an 11th sale and shows MongoDB refusing it.

---

## Decisions and trade-offs

| Decision | Alternative considered | Why this one |
|---|---|---|
| Redis Lua as the allocator | MongoDB only (atomic `findOneAndUpdate` on a counter) | Both are correct. MongoDB-only is simpler but the single hot document caps throughput at a few thousand ops/s; Lua gives in-memory speed and one global order. MongoDB-only is what I would pick for a small sale. |
| Lua, not `WATCH`/`MULTI` | Optimistic transactions | `MULTI` cannot branch on values it reads; `WATCH` retries endlessly under contention. Lua does conditional logic atomically. |
| No message queue | Kafka/BullMQ with one consumer | Redis already gives a total order. A queue adds a broker, asynchronous answers and polling. At millions of users I would add a *waiting room* in front, not a queue as the allocator. |
| FCFS by server arrival | Lottery among requests in the first N seconds | FCFS is immediate and auditable. A lottery is arguably fairer to slow networks; it would be a policy change in `reserve.lua` only. |
| Sweeper over a sorted set | Redis key TTL + keyspace notifications | Notifications are fire-and-forget: if no server is listening at the moment of expiry, the unit is lost forever. A sorted-set scan cannot miss one. |
| 10-minute hold, no extension | Extend the hold when checkout starts | Simpler to explain; the late-payment case is handled by refund. |
| Waitlist promotion inside `release.lua` | Return the unit to stock and let anyone grab it | FIFO fairness: the person who waited gets it, not the fastest re-clicker. |
| Polling for waitlist updates | WebSockets, email | Enough for this scope; one cheap Redis round trip per poll, rate-limited. |
| Plain JavaScript, native MongoDB driver | TypeScript, Mongoose | Fewer layers: every atomic operation is visible in the code. Driver 6.x is used because driver 7.x's handshake breaks under Jest's sandbox. |

**Known limits:** at 5,000 simultaneous users on one laptop the median response was about 5 s, mostly because every waitlisted request also writes a MongoDB document and the load generator shares the machine. Correctness held. To go further: skip the MongoDB write for waitlist entries (Redis already holds the order) or batch it, put an edge waiting room in front, and shard hot stock across several keys.

---

## Interview questions to be ready for

- *Why not `GET stock`, `if > 0`, `DECR` in Node?* The gap between the read and the write: see `tests/negative-control.test.js`.
- *Redis crashed mid-sale. What now?* AOF limits loss to about 1 s; rebuild from MongoDB; the sold-count guard blocks any oversell; fail closed while it is down.
- *Is it really fair?* FCFS by server arrival, with an arrival number per request as the audit trail; it is not click order, and nothing can be without trusting client clocks.
- *Payment succeeds one second after the hold expired?* `410`, refund-required order, and the unit is already with the next customer.
- *Two servers sweep at the same moment?* `release.lua` re-checks expiry and the reservation id atomically; one succeeds, the other is a no-op (tested).
- *A promoted customer's MongoDB write arrives before their older "waitlisted" write?* Seq-versioned writes: the older one is ignored (tested).
- *How would you scale to a million users or a thousand products?* A waiting room in front, Redis Cluster (keys are already hash-tagged per sale), stock sharded across keys for very hot products.
- *Why is reserve not behind an Idempotency-Key?* It is naturally idempotent: one hold per customer, and repeating the request returns the same hold.

---

## Project layout

```
flash-sale/
  docker-compose.yml           Redis 7 with AOF
  server/
    src/
      redis/lua/               reserve.lua, release.lua, confirm.lua  ← the core
      services/                sale, reservation, payment, expiryWorker, reconciler
      repositories/            all MongoDB access (sale, reservation, order)
      routes/  middleware/     HTTP layer: auth, rate limit, idempotency, HMAC, validation
      db/                      connections and indexes
    scripts/                   seed, demo-20, mock-gateway, load-test
    tests/                     128 tests incl. Lua branches, concurrency, failures, fuzz, negative control
  client/                      React + Vite demo (lamp board, cart, 12:00 rush)
```
