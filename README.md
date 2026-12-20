# Diwali flash sale: real-time inventory allocation

A backend (with a small React demo) that sells **10 phones at ₹10,000 (50% off ₹20,000)** when **20 customers press "Add to cart" at exactly 12:00 PM**. It decides who gets the phones, **never sells more than 10**, never gives one unit to two people, passes unpaid phones to the next person in line, and keeps working with thousands of customers clicking at once.

| | |
|---|---|
| **Live demo** | **https://carelon-flash-sale.vercel.app** (React on Vercel → Express on Render → Upstash Redis + MongoDB Atlas, all free tiers). The first load can take about a minute while the free Render server wakes up. See [section 21](#21-deploying-on-free-tiers) |
| **Stack** | Node.js 24 · Express 5 · Redis 7 (atomic Lua scripts) · MongoDB 8 (native driver) · React 19 + Vite |
| **Tests** | 170 server tests (Jest + Supertest) and 34 client tests (Vitest), run by GitHub Actions on every push and pull request to `main`, including a 2,000-operation random stress test and a test that proves the test suite can catch overselling |
| **Load test** | 1,000 customers across 4 server processes: exactly 10 phones allocated, 0 oversells, p95 700 ms |
| **Code** | everything lives in [`flash-sale/`](flash-sale/): [`server/`](flash-sale/server/) and [`client/`](flash-sale/client/) |

---

## Contents

1. [The problem in one paragraph](#1-the-problem-in-one-paragraph)
2. [The six questions, answered](#2-the-six-questions-answered)
3. [Run it](#3-run-it)
4. [Architecture](#4-architecture)
5. [Tech stack and why each piece was chosen](#5-tech-stack-and-why-each-piece-was-chosen)
6. [Key decisions](#6-key-decisions)
7. [The allocation algorithm (the Lua scripts)](#7-the-allocation-algorithm-the-lua-scripts)
8. [End-to-end flows](#8-end-to-end-flows)
9. [Data model](#9-data-model)
10. [API reference](#10-api-reference)
11. [Failure handling](#11-failure-handling)
12. [Security](#12-security)
13. [Testing: how we know overselling is impossible](#13-testing-how-we-know-overselling-is-impossible)
14. [Performance and scaling](#14-performance-and-scaling)
15. [The React demo](#15-the-react-demo)
16. [Project layout](#16-project-layout)
17. [Configuration](#17-configuration)
18. [Known limits and what I would do next](#18-known-limits-and-what-i-would-do-next)
19. [Interview questions to be ready for](#19-interview-questions-to-be-ready-for)
20. [How the work was delivered](#20-how-the-work-was-delivered)
21. [Deploying on free tiers](#21-deploying-on-free-tiers)

---

## 1. The problem in one paragraph

Ten identical units, many more buyers, and everyone arrives at the same instant. That is a **race condition on a counter**: if two servers each read "1 left" and both sell it, the shop has sold 11 phones. On top of the race there is a **time-limited promise**: putting a phone in the cart is a *hold*, not a purchase, and if the customer never pays, the phone must go to someone else. So the whole system reduces to two things:

1. an **atomic "take one if any are left"** that every server agrees on, and
2. a **lease that expires** and is handed on fairly.

Everything below is built around getting those two right, then surviving crashes, retries and load.

---

## 2. The six questions, answered

| Question | Answer |
|---|---|
| **1. Which 10 customers get the phones?** | The first 10 requests to **reach the server** (first come, first served). Redis runs one allocation script at a time, so "simultaneous" requests get a strict order, and each request is stamped with an arrival number (`seq`) as an audit trail. This is honest FCFS by **server arrival**, not by click: network jitter decides millisecond races, and no server can know true click order without trusting the customer's clock. |
| **2. What happens when all 20 click at once?** | All 20 run `reserve.lua`. The first 10 find stock and get a **10-minute hold** (`201 RESERVED`). The other 10 join a **first-in-first-out waitlist** and are told their position (`202 WAITLISTED`, positions 1–10). |
| **3. How do we make sure only 10 are allocated?** | The check ("is stock above 0?") and the decrement happen **inside one Lua script**, which Redis runs without interruption. No other request can slip in between. A second barrier sits in MongoDB: a payment is recorded only if `soldCount < totalStock`, in a single atomic update. |
| **4. How do we stop two customers getting the same unit?** | The phones are identical, so a unit is a *count*, and a count can only be decremented once. Each hold belongs to one customer and carries a unique `reservationId`; paying or releasing must present that id, so an old or replayed request cannot touch someone else's phone. Unique MongoDB indexes make duplicate reservations and duplicate orders impossible at the storage level. |
| **5. What if a customer adds to cart but never pays?** | The hold expires after 10 minutes. A sweeper checks every second and runs `release.lua`, which gives the phone **directly to waitlist #1** in the same atomic step, with a fresh 10-minute hold. If nobody is waiting, the phone goes back to stock. A failed payment and "remove from cart" take the same path immediately. |
| **6. What about thousands of customers at once?** | The Express servers hold no state, so you add more behind a load balancer; Redis gives one global order across all of them. Once stock is gone, requests are answered from memory. A per-customer rate limit (stored in Redis, so it holds across servers) and a waitlist cap bound the load. **Measured:** 1,000 customers on 4 processes and 5,000 on 8, with exactly 10 winners each time. |

---

## 3. Run it

**You need:** Node 20+ (built on 24), Docker (for Redis), and MongoDB listening on `127.0.0.1:27017`. No local MongoDB? Use `docker compose --profile full up -d` instead of the first command: it starts Redis **and** MongoDB 8 (stop any other MongoDB on port 27017 first).

```bash
cd flash-sale
docker compose up -d redis                 # Redis 7: AOF persistence, noeviction
#   or: docker compose --profile full up -d  # Redis + MongoDB 8

cd server
npm install
cp .env.example .env                       # turns on the demo routes the React app uses (ENABLE_DEV_ROUTES=1)
npm run seed -- --reset --start-in 30      # creates the Diwali sale, opening in 30 s
npm start                                  # http://localhost:4000

cd ../client
npm install
npm run build                              # the server now serves the app at http://localhost:4000
#   or, for live reload while editing:  npm run dev  ->  http://localhost:5173 (proxies /api)
```

**Try it in the browser.** Three tabs at the top switch between three ways to use the same sale:

1. **Shop** (one shopper): **Add to cart**, then **Pay** opens a checkout pop-up with a live countdown (UPI or card; test mode, no real money). Pay to reach the **Order placed** screen, close the pop-up to leave and come back before the clock runs out, or choose **Simulate a failed payment**. When all phones are taken the button becomes **Join the line**, and you are promoted automatically when someone ahead does not pay.
2. **20 customers** (the 12:00 rush): press **Send 20 clicks** to see 10 lamps light up and 10 customers join the line. **Click any customer** in the results (or in the line) to open their cart: add to cart, pay, simulate a failed payment, or remove the phone.
3. **Simulator**: any number of phones and customers, with winners who pay, fail or walk away.

At the bottom of the Shop and 20-customer pages, choose a **20-second** cart hold and **Restart sale** to watch carts expire and the line move within a minute.

**From the command line** (server running):

```bash
npm run demo                                         # 20 customers click at once, prints a table
node scripts/mock-gateway.js pay  <reservationId>    # signed "payment succeeded" callback
node scripts/mock-gateway.js fail <reservationId>    # signed "payment failed" callback
npm run load-test -- --users 1000 --procs 4          # multi-process proof; exits 1 on failure
```

**Tests:**

```bash
cd flash-sale/server && npm test     # 170 tests; uses Redis DB 1 and the flashsale_test database only
cd flash-sale/client && npm test     # 34 tests
cd flash-sale/client && npm run build
FUZZ_SEED=42 npx jest fuzz           # replay the random stress test with a chosen seed
```

**CI:** [`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs the same server suite against Redis 7 (`--appendonly yes --maxmemory-policy noeviction`) and MongoDB 8 containers, and the client tests plus the production build, on every push and pull request to `main`.

---

## 4. Architecture

### 4.1 System view

```mermaid
flowchart TB
    subgraph Clients
        B["Browser<br/>(React demo / shop)"]
        G["Payment gateway<br/>(mock, HMAC-signed callbacks)"]
        A["Admin<br/>(X-Admin-Key)"]
    end

    LB["Load balancer<br/>(round robin)"]

    subgraph API["N stateless Express servers (identical)"]
        direction TB
        MW["Middleware<br/>auth · rate limit · validation<br/>idempotency · signature check"]
        SVC["Services<br/>sale · reservation · payment"]
        BG["Background jobs<br/>expiry sweeper (every 1 s)<br/>reconciler (every 60 s)"]
        MW --> SVC
    end

    subgraph Redis["Redis 7: LIVE truth"]
        LUA["Lua scripts (atomic)<br/>reserve · release · confirm · seq-floor"]
        RK["stock · holds · holdIds<br/>waitlist · buyers · seq · meta"]
        LUA --- RK
    end

    subgraph Mongo["MongoDB 8: DURABLE truth"]
        S["sales<br/>(soldCount guard)"]
        R["reservations"]
        O["orders"]
    end

    B --> LB
    G --> LB
    A --> LB
    LB --> MW
    SVC -- "1 DECIDE<br/>(one atomic script)" --> LUA
    SVC -- "2 RECORD<br/>(idempotent, versioned writes)" --> Mongo
    BG -- "release expired holds" --> LUA
    BG -- "repair drift / rebuild" --> Mongo
    Mongo -. "rebuild after data loss" .-> RK
```

### 4.2 Who is the source of truth for what

This is the most important idea in the design.

| Store | Source of truth for | Why |
|---|---|---|
| **Redis** | **Live allocation**: how many phones are free, who holds one right now, the order of the line | Redis runs each Lua script to completion before starting the next, on one thread. That gives a single global order of every decision across every server, with no locks, at tens of thousands of operations per second. |
| **MongoDB** | **Money and ownership**: sales, reservations, orders, the number sold | It is durable. A Redis crash cannot erase a paid order. Its `soldCount < totalStock` check is the last line of defence against overselling, even if Redis lost data. |

**Rule of thumb:** Redis *decides*, MongoDB *records*. If recording fails, the decision is undone (compensation), so the two never disagree for long, and a background reconciler repairs anything a crash leaves behind.

### 4.3 Inside one server

```mermaid
flowchart LR
    REQ["HTTP request"] --> R["routes/"]
    R --> M["middleware/<br/>requireCustomer · rateLimit<br/>validateBody · idempotency<br/>requireGatewaySignature · requireAdmin"]
    M --> S["services/<br/>saleService · reservationService<br/>paymentService"]
    S --> L["redis/lua/*.lua<br/>(via ioredis defineCommand)"]
    S --> P["repositories/<br/>saleRepo · reservationRepo · orderRepo"]
    P --> DB[("MongoDB")]
    L --> RD[("Redis")]
    W["expiryWorker · reconciler"] --> S
    E["errorHandler<br/>{ error: { code, message } }"]
    S -. "AppError" .-> E
```

- **`app.js` builds the app from its connections** (`createApp({ redis, db, config })`) instead of connecting on its own. That is what lets tests hand it a dead Redis or a failing MongoDB.
- **All MongoDB access is in `repositories/`**, all Redis scripts in `redis/lua/`, and all business rules in `services/`. Routes only translate HTTP to service calls.

---

## 5. Tech stack and why each piece was chosen

| Layer | Choice | Why this | Alternatives considered |
|---|---|---|---|
| Runtime | **Node.js 24** | Non-blocking I/O suits a burst of short requests that mostly wait on Redis and MongoDB. Built-in `crypto.randomUUID`, `fetch` and HMAC mean no extra packages. | — |
| Language | **Plain JavaScript (CommonJS)** | Fewer layers to explain in an interview; every atomic operation is visible in the code. | TypeScript: safer types, but more setup and build steps for a small service. |
| HTTP | **Express 5** | The most widely known Node framework; Express 5 forwards async errors to the error handler automatically. | Fastify: faster, but the bottleneck here is the data stores, not the framework. |
| Allocation | **Redis 7 + Lua scripts** | An in-memory store that runs a whole script atomically: the check and the decrement cannot be separated. One global order across all servers. | MongoDB-only atomic counter (correct but a single hot document); locks (Redlock); a message queue (see [decisions](#6-key-decisions)). |
| Redis client | **ioredis 6** | `defineCommand` loads each Lua script once and calls it by hash (`EVALSHA`); `enableOfflineQueue: false` makes calls fail fast while Redis is down instead of running minutes later. | node-redis. |
| Durable store | **MongoDB 8, native driver 6.22** | Single-document atomic updates (`$inc` with a condition) are enough for every write, so the design works on the standalone server installed locally (no transactions needed). The native driver keeps each atomic operation explicit. | Mongoose: familiar in MERN, but hides the exact operation. PostgreSQL: also a great fit (row locks, transactions), but MongoDB completes the MERN stack. Driver 7.x was dropped because its handshake fails inside Jest's sandbox. |
| Validation | **Zod 4** | One schema gives both validation and a readable list of what is wrong (`400 VALIDATION_ERROR`). | Joi, express-validator. |
| Config | **dotenv** | Twelve-factor settings from the environment, with safe local defaults. | — |
| Frontend | **React 19 + Vite 8** | The "R" in MERN. Vite builds in about 100 ms and proxies `/api` in development; Express serves the built app in production mode. | Next.js: more than this demo needs. |
| Tests | **Jest 30 + Supertest**, **Vitest** | Supertest drives the real Express app in-process against real Redis and MongoDB (separate test database and Redis DB 1). Vitest shares Vite's config for the client. | Mocha/Chai. Mocks of Redis were rejected: the atomicity being tested only exists in a real Redis. |
| Infra | **Docker Compose** for Redis | One command; AOF persistence and `noeviction` set in the compose file. MongoDB runs as the existing local service. | — |

---

## 6. Key decisions

Each decision below was made explicitly (most confirmed before any code was written).

| # | Decision | Alternative | Why |
|---|---|---|---|
| 1 | **Redis Lua as the allocator, MongoDB as the ledger** | MongoDB only: `findOneAndUpdate({ stock: { $gt: 0 } }, { $inc: { stock: -1 } })` | Both are correct. MongoDB-only is simpler but every request hits one "hot" document, capping throughput at a few thousand per second. Redis gives in-memory speed and one global order. *For a small sale I would pick MongoDB-only.* |
| 2 | **Lua, not `WATCH`/`MULTI`** | Optimistic transactions | `MULTI` cannot branch on a value it has just read. `WATCH` aborts and retries whenever another client touches the key, which under a 12:00 rush means endless retries. Lua runs conditional logic atomically. |
| 3 | **First come, first served by server arrival** | A lottery among everyone who clicked in the first N seconds | Immediate, simple and auditable (every request has an arrival number). A lottery is arguably fairer to slow networks; it would only change `reserve.lua`. |
| 4 | **FIFO waitlist for the customers who miss out** | "Sold out, try again" | When a phone is freed it goes to the person who has waited longest, not the fastest re-clicker. Promotion happens **inside** `release.lua`, so nobody can grab the phone in between. |
| 5 | **10-minute hold, no extension at checkout** | Extend the hold when the customer starts paying | Simpler. A payment that arrives after expiry is refunded (`410`, order `REFUND_REQUIRED`). |
| 6 | **Fail closed when Redis is down** (`503`) | Fall back to allocating from MongoDB | Two allocators that can disagree is exactly how overselling happens. For 10 phones, a minute of "try again" beats one oversold phone. |
| 7 | **Waitlisted customers poll** `GET /reservations/me` | WebSockets, push, email | Enough for this scope: one cheap Redis read per poll, rate-limited. |
| 8 | **Expiry by sweeping a sorted set** (every second) | Redis key TTL + keyspace notifications | Notifications are fire-and-forget: if no server is listening at the moment a key expires, the phone is lost forever. A sorted set scanned by expiry time cannot miss one, and the scan is safe to run on every server at once. |
| 9 | **The sale's clock is Redis `TIME`** | Each server's own clock | Servers' clocks drift by seconds. With one clock, "has the sale started?" has the same answer on every server, to the millisecond. No scheduled job is needed to "switch the sale on". |
| 10 | **No MongoDB transactions** | Multi-document transactions | The local MongoDB is a standalone server, which cannot run them. Every write is a single-document atomic operation, every step is idempotent, and a reconciler repairs drift. In production I would still run a replica set. |
| 11 | **Money in paise (integers)** | Rupees as decimals | `0.1 + 0.2 !== 0.3` in floating point. ₹10,000 is stored as `1000000`. |
| 12 | **Plain JS, native driver, Jest** | TypeScript, Mongoose | Fewer abstractions; easier to defend line by line. |
| 13 | **Reserve has no Idempotency-Key** | Require one | It is idempotent by nature: one hold per customer, and repeating the request returns the same hold. Payment callbacks *do* use one. |

---

## 7. The allocation algorithm (the Lua scripts)

All five scripts live in [`flash-sale/server/src/redis/lua/`](flash-sale/server/src/redis/lua/). Each one reads Redis's own clock and checks that every key it needs exists **before** it changes anything; if state is missing it answers `STATE_MISSING` instead of guessing.

### `reserve.lua`: Add to cart

```mermaid
flowchart TD
    S(["reserve(userId, newReservationId)"]) --> K{"sale state<br/>complete?"}
    K -- no --> SM["STATE_MISSING → 503"]
    K -- yes --> T{"now < startAt?"}
    T -- yes --> NS["NOT_STARTED → 403"]
    T -- no --> E{"now ≥ endAt?"}
    E -- yes --> EN["ENDED → 410"]
    E -- no --> BU{"already bought?"}
    BU -- yes --> AP["ALREADY_PURCHASED → 409"]
    BU -- no --> H{"already holding?"}
    H -- "yes, still valid" --> AR["ALREADY_RESERVED → 200<br/>(same hold, same id)"]
    H -- "yes, but expired" --> HE["HOLD_EXPIRED → 409<br/>(being passed on; retry)"]
    H -- no --> W{"already waiting?"}
    W -- yes --> AW["ALREADY_WAITLISTED → 202<br/>(current position)"]
    W -- no --> SEQ["seq = INCR arrival counter"]
    SEQ --> ST{"stock > 0?"}
    ST -- yes --> FQ{"someone already<br/>waiting?"}
    FQ -- no --> RES["DECR stock<br/>add hold (expires now + 10 min)<br/>RESERVED → 201"]
    FQ -- "yes (repaired state only)" --> PR["unit goes to the HEAD of the line<br/>newcomer joins the back<br/>WAITLISTED → 202"]
    ST -- no --> CAP{"line full?"}
    CAP -- yes --> SO["SOLD_OUT → 409"]
    CAP -- no --> WL["join line at seq<br/>WAITLISTED → 202 + position"]
```

Two details worth knowing. `ALREADY_RESERVED` also returns the sale's latest decision number, so the server can **re-record a hold MongoDB missed** (a crash between "Redis decided" and "MongoDB recorded" heals itself on the customer's next click). And the "someone already waiting" branch is a **fairness guard**: normally a free unit and a waiting customer never exist together, but if state was ever repaired into that shape, a newcomer still cannot jump the queue.

### `release.lua`: expiry, failed payment, remove from cart

1. If the hold does not exist, or its `reservationId` does not match → `NOOP` (so releasing twice, or with an old id, does nothing).
2. In expiry mode, if the hold has **not** actually expired yet → `NOOP` (so two servers sweeping at the same moment cannot double-release).
3. Remove the hold. Then, **if the sale is still running and someone is waiting**: pop waitlist #1 and give them a new hold with a fresh id → `PROMOTED`. The phone never passes through stock, so no newcomer can take it.
4. Otherwise put the phone back in stock → `RELEASED`.

### `confirm.lua`: payment succeeded

- Already a buyer with this same reservation → `ALREADY_CONFIRMED` (a retry; safe).
- The hold is not theirs, or has a different id → `NOT_HELD`.
- The hold has expired → `EXPIRED` (refund).
- Otherwise move the customer from *holds* to *buyers* → `CONFIRMED`.

### `rebuild-swap.lua`

Puts a sale rebuilt from MongoDB live, atomically, and **only if nobody else already has**. Two servers can both notice a sale's keys are missing and both rebuild; if the slower one then overwrote the live state with its older MongoDB snapshot, customers who were told "reserved" would silently lose their phones. So an automatic rebuild refuses to overwrite a complete sale, a per-sale lock (with an expiry) stops two servers rebuilding at once, and only an operator's `?force=1` may overwrite.

### `seq-floor.lua`

Raises the arrival counter to at least a given value. Used at startup and by the reconciler so that, after Redis lost its last second of data, new decisions are still numbered **above** anything MongoDB has seen.

### The invariant

At every moment, for every sale:

```
free stock + phones in carts + phones paid  ==  totalStock (10)
and nobody is waiting while stock > 0
```

The test suite checks this after **every** operation of a 2,000-operation random run.

---

## 8. End-to-end flows

### 8.1 The 12:00 rush

```mermaid
sequenceDiagram
    autonumber
    participant C as 20 customers
    participant API as Express servers (any of N)
    participant R as Redis (reserve.lua)
    participant M as MongoDB

    Note over C,API: 11:59:59: clicks before startAt get 403 SALE_NOT_STARTED, nothing is queued
    C->>API: POST /api/sales/diwali-2026-phone/reserve (×20 at once)
    API->>API: auth (Bearer userId) → rate limit
    API->>R: reserveUnit(user, newReservationId)
    Note over R: Redis runs the 20 scripts ONE AT A TIME
    R-->>API: customers 1–10: RESERVED {reservationId, expiresAt, seq}
    R-->>API: customers 11–20: WAITLISTED {position 1–10, seq}
    API->>M: upsert reservation (only if seq is newer than stored)
    alt MongoDB write fails
        API->>R: release the hold (compensation)
        API-->>C: 503 DB_UNAVAILABLE (retry)
    else recorded
        API-->>C: 201 RESERVED (10 customers) / 202 WAITLISTED + position (10 customers)
    end
    loop every few seconds (waitlisted customers)
        C->>API: GET /api/sales/:id/reservations/me
        API-->>C: WAITLISTED position N, or RESERVED + new expiresAt once promoted
    end
```

### 8.2 Payment succeeds

```mermaid
sequenceDiagram
    autonumber
    participant G as Payment gateway
    participant API as Express
    participant R as Redis (confirm.lua)
    participant M as MongoDB

    G->>API: POST /api/payments/confirm {reservationId, paymentRef, amount}<br/>X-Payment-Timestamp, X-Payment-Signature, Idempotency-Key
    API->>API: signature valid and fresh? (else 401)
    API->>API: Idempotency-Key seen before? → replay the stored response
    API->>M: order already exists for this reservation?
    alt yes, same paymentRef
        API-->>G: 200 same orderId (retry)
    else yes, different paymentRef
        API-->>G: 409 DUPLICATE_PAYMENT {refund: true}
    end
    API->>M: amount == salePrice? (else 400)
    API->>R: confirmUnit(user, reservationId)
    alt EXPIRED / NOT_HELD
        API->>M: order with status REFUND_REQUIRED
        API-->>G: 410 RESERVATION_EXPIRED (refund)
    else CONFIRMED / ALREADY_CONFIRMED
        API->>M: sales.updateOne({soldCount < totalStock, rid not yet counted},<br/>{$inc soldCount, $push rid})
        alt guard refuses (would be an 11th sale)
            API->>R: remove the customer from buyers
            API-->>G: 409 SOLD_COUNT_GUARD (refund, alert)
        else counted
            API->>M: insert order (unique per reservation and per paymentRef)
            API->>M: reservation → CONFIRMED
            API-->>G: 200 {status: CONFIRMED, orderId}
        end
    end
```

### 8.3 Cart expires, payment fails, or customer removes the phone

```mermaid
sequenceDiagram
    autonumber
    participant SW as Expiry sweeper (every server, every 1 s)
    participant API as Express
    participant R as Redis (release.lua)
    participant M as MongoDB
    participant W as Waitlist #1

    alt hold expired
        SW->>R: holds with expiry ≤ now (sorted-set range)
        SW->>R: releaseUnit(user, rid, expiredOnly)
    else payment failed (gateway) or "remove from cart" (customer)
        API->>R: releaseUnit(user, rid)
    end
    Note over R: one atomic step
    alt sale running and someone waiting
        R->>R: pop waitlist #1, new hold for 10 min, new reservationId
        R-->>API: PROMOTED {promotedUser, promotedRid, expiresAt}
        API->>M: old reservation → EXPIRED / PAYMENT_FAILED / CANCELLED
        API->>M: waitlist #1's reservation → RESERVED (new id, new expiry)
        W->>API: next poll of /reservations/me
        API-->>W: RESERVED, pay before expiresAt
    else nobody waiting, or sale ended
        R->>R: stock + 1
        R-->>API: RELEASED
    end
```

### 8.4 A reservation's life

```mermaid
stateDiagram-v2
    [*] --> RESERVED: reserve, stock left
    [*] --> WAITLISTED: reserve, no stock
    WAITLISTED --> RESERVED: a phone is freed and this customer is first in line
    RESERVED --> CONFIRMED: payment succeeded in time
    RESERVED --> EXPIRED: 10 minutes passed
    RESERVED --> PAYMENT_FAILED: gateway reported failure
    RESERVED --> CANCELLED: customer removed it
    EXPIRED --> RESERVED: clicks again and gets a phone
    EXPIRED --> WAITLISTED: clicks again, joins the back of the line
    PAYMENT_FAILED --> RESERVED: clicks again
    PAYMENT_FAILED --> WAITLISTED: clicks again
    CANCELLED --> RESERVED: clicks again
    CANCELLED --> WAITLISTED: clicks again
    CONFIRMED --> [*]
```

There is **one reservation document per customer per sale** (unique index), which moves through these states. A paid customer cannot reserve again (`409 ALREADY_PURCHASED`).

### 8.5 Startup and recovery

```mermaid
flowchart LR
    A["Connect Redis + MongoDB"] --> B["Ensure indexes"]
    B --> C["Load Lua scripts"]
    C --> D["For every sale:<br/>state complete in Redis?"]
    D -- no --> E["Rebuild from MongoDB:<br/>buyers ← CONFIRMED<br/>holds ← unexpired RESERVED<br/>line ← WAITLISTED by arrival<br/>stock = total − bought − held"]
    D -- yes --> F["Refresh settings<br/>raise arrival counter ≥ MongoDB's"]
    E --> G["Start sweeper (1 s)"]
    F --> G
    G --> H["Run reconciler once,<br/>then every 60 s"]
    H --> I["Listen on :4000"]
```

The reconciler repairs drift in both directions, with a 30-second grace period so it never "repairs" a write that is still in flight:
- a hold in Redis with no MongoDB record → record it;
- someone waiting in Redis with no record → record it;
- a MongoDB `RESERVED` with no live hold in Redis → mark it `EXPIRED`;
- a buyer in Redis whose purchase is missing in MongoDB → flag it;
- a corrupted hold in Redis with no reservation id → skip it and log it (never write a `null` reservation id into MongoDB);
- and if Redis is missing part of a sale → rebuild it.

Each grace check compares timestamps from **one** clock: Redis-derived times (hold expiry) against Redis `TIME`, and MongoDB's `updatedAt` (written by Node) against Node's clock. Clock skew between an app server and Redis can therefore never trigger a repair too early or too late. The rebuild also judges "is this hold still live?" by Redis `TIME`.

---

## 9. Data model

### 9.1 Redis

Every key of a sale contains `{saleId}` in braces (a *hash tag*), so on a Redis Cluster all of a sale's keys live on the same node, which Lua scripts require.

| Key | Type | Contents |
|---|---|---|
| `sale:{id}:meta` | hash | start and end time (epoch ms), hold length, total stock, prices, waitlist cap |
| `sale:{id}:stock` | string | phones free right now |
| `sale:{id}:holds` | sorted set | customer → hold expiry (ms); the sweeper reads everything scored below *now* |
| `sale:{id}:holdIds` | hash | customer → current `reservationId` |
| `sale:{id}:waitlist` | sorted set | customer → arrival number (gives FIFO order and an O(log n) position) |
| `sale:{id}:buyers` | hash | customer → paid `reservationId` (one purchase per customer; recognises retries) |
| `sale:{id}:seq` | counter | arrival number / version of every decision |
| `idem:{scope}:{key}` | string, 24 h | stored response for a payment `Idempotency-Key` |
| `rl:{scope}:{user}:{second}` | counter, 2 s | per-customer rate-limit window |

**Persistence:** AOF with `appendfsync everysec` (lose at most about 1 second on a crash) and `maxmemory-policy noeviction` (when memory is full Redis refuses writes, so the API fails closed, instead of silently deleting stock or cart keys).

### 9.2 MongoDB

| Collection | Main fields | Indexes |
|---|---|---|
| `sales` | `_id` (sale id), `product {name, sku}`, `originalPrice`, `salePrice`, `discountPct` (prices in **paise**), `totalStock`, `soldCount`, `confirmedReservationIds` (at most 10), `startAt`, `endAt`, `holdTtlSec`, `maxWaitlist` | `_id` (rejects duplicate sales: `409`) |
| `reservations` | `saleId`, `userId`, `status`, `reservationId`, `expiresAt`, `waitlistSeq`, `lastSeq`, `orderId`, `history[]` | **unique** `saleId + userId` · **unique** `reservationId` · `saleId + status + expiresAt` · `saleId + status + waitlistSeq` |
| `orders` | `saleId`, `userId`, `reservationId`, `paymentRef`, `amount`, `status` (`CONFIRMED` or `REFUND_REQUIRED`), `reason` | **unique** `reservationId` · **unique** `paymentRef` |

**The sold-count guard** (the last line of defence, one atomic update):

```js
sales.updateOne(
  { _id: saleId, $expr: { $lt: ['$soldCount', '$totalStock'] }, confirmedReservationIds: { $ne: rid } },
  { $inc: { soldCount: 1 }, $push: { confirmedReservationIds: rid } }
)
```

It cannot go above 10, and the same reservation can never be counted twice, so retries are safe.

**Out-of-order writes:** each Redis decision carries a `seq` that only goes up. MongoDB applies a write only if its `seq` is higher than the stored `lastSeq`. So if a customer is waitlisted and promoted a moment later, but the "waitlisted" write reaches MongoDB *second*, it is ignored.

---

## 10. API reference

Errors always look like `{ "error": { "code": "...", "message": "...", "details": ... } }`.

**Authentication**
- Customers: `Authorization: Bearer <userId>`. This is a **development stand-in** for real JWT verification; the user id format is validated.
- Admins: `X-Admin-Key` (compared in constant time).
- Payment gateway: `X-Payment-Timestamp` (unix seconds) and `X-Payment-Signature` = HMAC-SHA256 of `"<timestamp>.<raw body>"` with a shared secret.

| Method and path | Who | Purpose | Success | Errors |
|---|---|---|---|---|
| `GET /api/sales/:saleId` | anyone | Sale details, `status` (`UPCOMING`, `ACTIVE`, `SOLD_OUT`, `ENDED`), stock left, line length, server time | `200` | `404 SALE_NOT_FOUND` · `503 SALE_STATE_UNAVAILABLE` |
| `POST /api/sales/:saleId/reserve` | customer | Add to cart | `201 RESERVED {reservationId, expiresAt}` · `200` already reserved · `202 WAITLISTED {position}` | `403 SALE_NOT_STARTED` · `410 SALE_ENDED` · `409 ALREADY_PURCHASED / SOLD_OUT / HOLD_EXPIRED` · `429` · `503` |
| `GET /api/sales/:saleId/reservations/me` | customer | My status (waitlisted customers poll this) | `200 {status, reservationId?, expiresAt?, position?, orderId?}` | `404 NO_RESERVATION` · `429` |
| `DELETE /api/reservations/:reservationId` | owner | Remove from cart (phone goes to the line) | `200 {released, promotedUserId?}` | `403` not yours · `404` |
| `POST /api/payments/confirm` | gateway | Payment succeeded | `200 {status: CONFIRMED, orderId}` (a retry returns the same) | `400 AMOUNT_MISMATCH` · `401 INVALID_SIGNATURE / SIGNATURE_EXPIRED` · `404` · `409 DUPLICATE_PAYMENT / SOLD_COUNT_GUARD` (refund) · `410 RESERVATION_EXPIRED` (refund) · `422` key reused with another body |
| `POST /api/payments/failure` | gateway | Payment failed: release the phone | `200 {released, promotedUserId?}` (repeat-safe) | `401` · `404` · `409 ALREADY_PAID` (a confirmed order exists) · `409 REFUND_REQUIRED` (an earlier payment got no unit and is being refunded) |
| `POST /api/admin/sales` | admin | Schedule a sale | `201` | `400 VALIDATION_ERROR` · `409` already exists |
| `POST /api/admin/sales/:id/release-expired` | admin | Run the expiry sweep now | `200 {released, promoted}` | `404` |
| `POST /api/admin/sales/:id/rebuild-cache[?force=1]` | admin | Rebuild Redis from MongoDB. A sale whose Redis state is complete is left alone (`200 {skipped: true}`) because MongoDB can lag Redis and a rebuild would drop live holds; `?force=1` overwrites it | `200 {stock, holds, waitlist, buyers, seq}` | `404`, `409 REBUILD_IN_PROGRESS` |
| `POST /api/admin/sales/:id/reconcile` | admin | Repair Redis/MongoDB drift now | `200` summary | `404` |
| `GET /health` | anyone | Redis and MongoDB reachable? | `200` | `503` |
| `/api/dev/*` | demo only | Board, reset, simulated payment and `pay-all` (pays every open cart in one request) for the React demo. **Opt-in (`ENABLE_DEV_ROUTES=1`) and never mounted when `NODE_ENV=production`** (tested). | | |

**Example**

```bash
curl -X POST localhost:4000/api/sales/diwali-2026-phone/reserve -H "Authorization: Bearer u1"
# 201 {"status":"RESERVED","reservationId":"…","expiresAt":"2026-12-19T12:10:00.000Z"}

curl -X POST localhost:4000/api/sales/diwali-2026-phone/reserve -H "Authorization: Bearer u11"
# 202 {"status":"WAITLISTED","position":1}
```

---

## 11. Failure handling

| What fails | What happens | Why |
|---|---|---|
| **Redis down** | `503 STORE_UNAVAILABLE` immediately. No fallback allocation. The client reconnects on its own and does not queue commands meanwhile. | **Fail closed.** A second allocator that can disagree is how overselling happens. |
| **MongoDB down when reserving** | The Redis hold is undone and the customer gets `503 DB_UNAVAILABLE`. | Never hold a phone for someone with no durable record. |
| **Crash between the Redis step and the MongoDB step** | Payments: the gateway retries, and every step is idempotent. Holds and the line: the reconciler (at boot and every 60 s) writes what is missing. | No transactions, so correctness comes from idempotency plus repair. |
| **Redis loses all its data** | At startup, by the reconciler, or via `rebuild-cache`: stock, holds, the line (original order) and buyers are rebuilt from MongoDB. Large collections (a line of up to 1,000,000) are written to staging keys in batches of 5,000, then swapped in by one small `MULTI` (`RENAME`) inside one Lua script, so nobody sees a half-rebuilt sale and no single write is huge. The swap is **conditional**: it only runs while the sale's state is incomplete, so a slow second server can never overwrite a sale that has already come back to life. A per-sale lock (with an expiry) keeps two servers from rebuilding at once. | AOF limits loss to about 1 s. A hold made in that last second returns to stock; the MongoDB sold-count guard still blocks any oversell. |
| **Redis loses only some keys** (say, the stock key) | Scripts check every key first and refuse: `503 SALE_STATE_UNAVAILABLE`. The reconciler rebuilds the sale. | A missing stock key read as 0 would silently waitlist everyone. Refusing is safe; guessing is not. |
| **Redis restarts behind MongoDB** | The arrival counter is raised to at least MongoDB's highest `lastSeq`. | Otherwise new writes would look older than old ones and be ignored. |
| **Redis memory full** | `noeviction`: writes are refused and the API answers 503. | Eviction would delete stock or carts without anyone noticing. |
| **MongoDB down while carts expire** | The sweeper keeps the last known list of sales and keeps releasing. | Expiry only needs Redis; a database outage must not freeze phones in abandoned carts. |
| **Payment arrives after the hold expired** | `410 RESERVATION_EXPIRED`, an order marked `REFUND_REQUIRED`, and the phone is already with the next customer. | The 10-minute promise to the next person is kept. |
| **Two different payments for one reservation** | The first wins; the second gets `409 DUPLICATE_PAYMENT` with `refund: true`. One order, `soldCount` +1. | The unique index on `reservationId` decides; the loser is never told "success". |
| **Duplicate clicks, retries, replayed callbacks** | Reserve returns the same hold. Payments replay the stored response (Idempotency-Key; transient answers such as `404` are never stored) and unique indexes stop duplicates. A duplicate click also re-records a hold MongoDB missed. Releases must present the matching `reservationId`. | Every operation is safe to repeat. |
| **Server crash or restart** | Servers hold no state. Carts live in Redis and the sweeper resumes. Several servers sweeping at once is safe, because expiry is re-checked inside Lua. | — |
| **Corrupted hold with no reservation id** | The sweeper skips it and stops the batch if nothing was freed, instead of looping forever. | Defensive: one bad entry must not stall expiry for everyone. |

---

## 12. Security

| Risk | Protection |
|---|---|
| A customer "pays" by calling the payment callback themselves | Callbacks must carry an HMAC-SHA256 signature made with a secret only the gateway has, compared in constant time. |
| A captured callback is replayed later | The timestamp is inside the signed text; callbacks more than 5 minutes old get `401 SIGNATURE_EXPIRED`. Replays inside the window are harmless because every payment step is idempotent. |
| Someone releases another customer's phone | `DELETE /api/reservations/:id` checks ownership (`403`), and `release.lua` requires the matching `reservationId`. |
| One customer floods the API | Per-customer rate limit in Redis (5 reserve calls and 10 status calls per second by default), shared by all servers: `429`. |
| Paying the wrong amount | The amount must equal the sale price exactly (`400 AMOUNT_MISMATCH`). |
| Admin key guessed by timing | Compared with `crypto.timingSafeEqual` on SHA-256 digests. |
| Demo shortcuts reach production | `/api/dev/*` is off unless `ENABLE_DEV_ROUTES=1`, is never mounted when `NODE_ENV=production`, and a test checks it. A production server also refuses to boot with the default `ADMIN_KEY` / `PAYMENT_WEBHOOK_SECRET`, or with secrets under 16 characters. The gateway secret never reaches the browser: the demo's "Pay" button goes through a server route that signs on the server. |
| Malformed input | Every body is validated with Zod; IDs are checked against strict patterns. |

**Not production-grade on purpose:** customer authentication is a stub (`Bearer <userId>`). In production this would be JWT or session verification, and the rate limit would also apply per IP and per device.

---

## 13. Testing: how we know overselling is impossible

All tests run against a **real** Redis (DB 1) and a **real** MongoDB (`flashsale_test`), wiped before each test. The test helper refuses to run against any other database.

| Suite | Tests | What it proves |
|---|---|---|
| `lua.test.js` | 21 | Every branch of `reserve`, `release`, `confirm` and `seq-floor`, including missing state, expired holds, a full line, and Redis time conversion |
| `concurrency.test.js` | 5 | 20 customers at once → exactly 10 `201` + 10 `202` (positions 1–10); arrival order is first come, first served; 1,000 customers → exactly 10 holds; one customer clicking 50 times → one hold |
| `reservation.test.js` | 9 | Duplicate clicks, expired hold, sale window, waitlist cap, authentication, stale MongoDB writes ignored |
| `status.test.js` | 9 | `/reservations/me` for every state, including live waitlist position |
| `expiry.test.js` | 12 | Carts expire, #1 is promoted and #2 moves to position 1, no promotion after the sale ends, two sweepers at once, a burst of 40 expiries released side by side with no waiter served twice |
| `payment.test.js` | 23 | Pay, retry, same Idempotency-Key, different paymentRef (`DUPLICATE_PAYMENT`), two racing payments, pay after expiry (`410` + refund, `soldCount` unchanged), failed payment → promotion, second failure is a no-op, signature forged or too old, sold-count guard closes the reservation as `REFUND_REQUIRED`, a failure callback after a refund says `REFUND_REQUIRED` (not `ALREADY_PAID`) |
| `failure.test.js` | 12 | Redis down → `503` and nothing written; MongoDB write fails → `503` and the hold is undone; partial Redis data loss; counter behind MongoDB; sweeper during a MongoDB outage; 150 corrupted holds |
| `correctness.test.js` | 10 | Transient `404` never replayed, hold re-recorded on a duplicate click, CONFIRMED can never regress (and a lost confirmation is replayed), a free unit goes to the head of the line, waitlist rollback that races a promotion |
| `recovery.test.js` | 6 | Stale rebuild cannot overwrite a live sale, two servers rebuilding at once, rebuild lock owner and expiry, `?force=1` |
| `operations.test.js` | 11 | Production config refuses defaults, dev routes opt-in, reconciler passes never overlap, Redis outage vs bug logging |
| `hardening.test.js` | 11 | Rate limit, reconciler repairs, Redis wiped then `rebuild-cache` restores the exact same state |
| `reconciler.test.js` | 6 | Orphan holds (no reservation id) are skipped without a crash or duplicate-key error; grace checks use Redis `TIME` with the app clock an hour ahead or behind |
| `rebuild.test.js` | 3 | A 150,000-person line rebuilds (the old `Math.max(...array)` overflowed the stack); holds are kept or dropped by Redis `TIME`, not the app clock |
| `sale.test.js`, `health.test.js`, `dev.test.js` | 29 | Sale creation and status, health checks, demo routes off in production |
| `fuzz.test.js` | 1 | **2,000 random concurrent operations** (reserve, pay, fail, cancel, expire, duplicate payment, forged release). After every round: the invariant holds, `soldCount ≤ 10`, Redis and MongoDB agree on how many sold, and at the end the reconciler finds **nothing** to repair. Seeded and replayable. |
| `negative-control.test.js` | 2 | A naive "read stock, check, write stock − 1" version run under the same load **does** oversell. This proves the tests are capable of catching the bug they guard against. |

**Five layers of proof that overselling cannot happen:**
1. **By construction:** the check and the decrement are one atomic Lua script.
2. **By the database:** MongoDB's guarded update cannot count past `totalStock`, and unique indexes forbid duplicates, even if application code were wrong. A test simulates Redis wrongly allowing an 11th sale and shows MongoDB refusing it.
3. **By random testing:** the invariant is checked after every one of 2,000 random operations, across several seeds.
4. **By a negative control:** the broken version visibly oversells under the same harness.
5. **By real processes:** the load test runs several separate server processes; winners are spread across them and still total exactly 10.

---

## 14. Performance and scaling

**Measured on one laptop** (`npm run load-test`; the load generator, all server processes, Redis and MongoDB share the machine):

| Run | Result | Latency | Throughput |
|---|---|---|---|
| 1,000 customers, 4 processes | 10 × `201`, 990 × `202`, 0 other; **0 oversold**; winners per process 5 / 4 / 1 / 0 | p50 645 ms · p95 700 ms · p99 705 ms | ≈ 1,250 req/s |
| 5,000 customers, 8 processes | exactly 10 winners, 0 oversold | p50 ≈ 4.9 s | — |

**The bottleneck is not Redis.** Each of the thousands of waitlisted requests also writes a MongoDB document, and the load generator competes for the same CPU. Correctness held at every size.

**How it scales further:**
- **More servers:** they hold no state; add them behind the load balancer.
- **Cheaper waitlist entries:** Redis already holds the line's order, so the MongoDB write for waitlisted customers could be batched or made asynchronous.
- **A waiting room** at the edge (CDN) for millions of visitors, letting people through at a controlled rate.
- **Redis Cluster:** keys are already hash-tagged per sale, so different sales spread across nodes.
- **Very hot single products:** split the stock across several keys ("buckets") to spread load, at the cost of strict global ordering.

---

## 15. The React demo

A small app in [`flash-sale/client/`](flash-sale/client/) with **three tabs**, one hash route each, so the static build needs no server rewrite rules. It uses a light "rangoli" palette: indigo ink on a lilac-white page, marigold for the one action that matters, magenta for a running clock, emerald for "yours" (Bricolage Grotesque and Figtree fonts).

**Shop** (`#/`): one shopper, one phone, from product page to order.
- A progress bar (Choose, Cart, Pay, Order placed) and the phone with live availability (one dot per phone).
- **Add to cart** (or **Join the line** when sold out, with automatic promotion), a large hold countdown, and a **checkout pop-up**: UPI or card with field validation (card number checksum, expiry, CVV), a visible countdown, **Leave payment?** that keeps the phone in the cart until the clock runs out, **Simulate a failed payment**, and a "time is up" state if the hold expires while it is open. It is a stand-in for a gateway's hosted checkout and moves no money; "Pay" calls the real confirm flow on the server.
- An **Order placed** screen with the order ID, which survives a page reload.

**20 customers** (`#/rush`): the use case itself.
- **The lamp row:** one oil lamp per phone. Lit marigold when free, magenta with the holder's name and a countdown when in a cart, emerald when paid.
- **The 12:00 rush:** sends all 20 customers' clicks at the instant the sale opens (timed by the server's clock). Each customer's tile then follows them live ("Paid", "Has a phone in cart", "In line, number N", "No phone now"). **Click a tile** (or a name in the line) to open that customer's cart and act for them: add to cart, pay, simulate a failed payment, or remove the phone. **Pay all N carts at once** (also on the Simulator) pays every open cart in one request.

**Simulator** (`#/simulator`): choose any number of phones and customers, and what the winners do (pay, fail, walk away; the default is 70% pay and 30% fail, so every cart settles); watch the line cascade in waves as holds expire. **Stop here** cancels every request in flight and returns to idle at once. Once every phone is paid and no cart is open, the people still in line are shown as *missed out* and the line closes. The page redraws only when the board changes, so it stays smooth with 1,000 customers.

**Restart the sale**: on the Shop, when the sale is sold out or ended, the main button is **Restart the sale** (10 fresh phones that open in 10 seconds; "Or join the line" stays as a second choice). The full panel is at the bottom of the Shop and 20-customer pages: choose when it opens and how long carts last (for example 20 seconds, to watch expiry and promotion quickly). A rush that is armed (waiting for the old opening time) is cancelled, so its clicks never land on the restarted sale.

All countdowns use the **server's** time (sent with every sale response), not the browser's clock. The demo's Pay, Restart and live board use the `/api/dev` routes, which are off unless `ENABLE_DEV_ROUTES=1` (see [section 12](#12-security)).

---

## 16. Project layout

```
README.md                         ← this file
render.yaml                       Render Blueprint for the API (free plan)
.github/workflows/ci.yml          server tests (Redis 7 + MongoDB 8), client tests + build
flash-sale/
├── docker-compose.yml            Redis 7: AOF everysec + noeviction; MongoDB 8 under the "full" profile
├── server/
│   ├── src/
│   │   ├── server.js             startup: connect, indexes, scripts, rebuild/sync, sweeper, reconciler, graceful shutdown
│   │   │                         (idle keep-alive sockets closed at once; force-close after 5 s)
│   │   ├── app.js                createApp({ redis, db, config }) — testable app factory
│   │   ├── config.js             settings from the environment
│   │   ├── errors.js             AppError(status, code, message, details)
│   │   ├── db/                   mongo.js · redis.js · indexes.js
│   │   ├── redis/
│   │   │   ├── lua/              reserve.lua · release.lua · confirm.lua · rebuild-swap.lua · seq-floor.lua   ← the core
│   │   │   ├── scripts.js        registers the scripts (defineCommand → EVALSHA)
│   │   │   ├── keys.js           hash-tagged key names
│   │   │   ├── guard.js          Redis unreachable → 503 (cause logged), script error or code bug → 500
│   │   │   └── time.js           Redis TIME → milliseconds
│   │   ├── services/             saleService · reservationService · paymentService · saleState
│   │   │                         expiryWorker · reconciler
│   │   ├── repositories/         saleRepo · reservationRepo · orderRepo (all MongoDB access)
│   │   ├── routes/               sales · reservations · payments · admin · health · dev
│   │   ├── middleware/           auth · rateLimit · validate · idempotency · gatewaySignature · errorHandler
│   │   └── payments/signature.js HMAC sign/verify with timestamp
│   ├── scripts/                  seed · demo-20 · mock-gateway · load-test
│   └── tests/                    18 suites, 170 tests (+ helpers/)
└── client/
    ├── vercel.json               builds the app and proxies /api to the Render server
    └── src/                      Shop.jsx (one shopper) · App.jsx (20 customers) · Simulator.jsx
        │                         api.js · hooks.js · checkout.js · format.js · rushTimer.js · simulation.js
        └── components/           TopBar · PhoneArt · CheckoutModal · OrderPlaced · RestartPanel
                                  LampRow · CartPanel · RushPanel
```

---

## 17. Configuration

All settings come from environment variables (a `.env` file works too); the defaults are for local development.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `4000` | HTTP port |
| `MONGO_URI` | `mongodb://127.0.0.1:27017` | MongoDB connection |
| `MONGO_DB` | `flashsale` | database name (tests use `flashsale_test`) |
| `REDIS_URL` | `redis://127.0.0.1:6379/0` | Redis connection (tests use DB 1) |
| `NODE_ENV` | — | `production` forces the `/api/dev` demo routes off and makes the server refuse to start with default or short secrets |
| `ENABLE_DEV_ROUTES` | off | `1` mounts the unauthenticated `/api/dev` demo routes (needed by the React client; local use only) |
| `ADMIN_KEY` | `dev-admin-key` | admin endpoint key — **required in production (16+ chars)** |
| `PAYMENT_WEBHOOK_SECRET` | `dev-payment-secret` | shared HMAC secret with the gateway — **required in production (16+ chars)** |
| `SWEEP_INTERVAL_MS` | `1000` | how often expired carts are released |
| `RECONCILE_INTERVAL_MS` | `60000` | how often Redis and MongoDB are compared and repaired |
| `RESERVE_RATE_LIMIT` | `5` | add-to-cart calls per customer per second |
| `STATUS_RATE_LIMIT` | `10` | status polls per customer per second |

Per-sale settings (set when the sale is created): `totalStock`, `originalPrice`, `discountPct`, `startAt`, `endAt`, `holdTtlSec` (default 600 = 10 minutes), `maxWaitlist` (default 1,000).

---

## 18. Known limits and what I would do next

| Limit | Next step |
|---|---|
| Customer login is a stub | Real JWT/session verification; rate limit per IP and device too. |
| Waitlisted customers stay "waitlisted" after the sale ends, and cannot leave the line | Close out the line when the sale ends; add a "leave the line" endpoint. |
| A promoted customer whose MongoDB write failed gets `404` when paying, until the reconciler runs (at most 60 s). A customer who clicks again heals it at once, and the `404` is never cached by the idempotency layer | Retry the write in the background straight away. |
| No hold extension at checkout, so a slow payment can be refunded | Extend the hold once, when the customer enters the payment page. |
| Many fake customer ids would get round the per-customer rate limit | Real authentication plus per-IP limits and a waiting room. |
| Waitlisted customers poll | Server-sent events or WebSockets to push "your phone is ready". |
| One MongoDB write per waitlisted request limits throughput at 5,000+ | Batch or defer those writes; Redis already holds the order. |
| Standalone MongoDB | A replica set (durability, failover, and transactions if ever needed). |
| Single Redis | Redis Sentinel or Cluster with AOF on replicas. |

---

## 19. Interview questions to be ready for

- **Why not `GET stock`, then `if > 0`, then `DECR`, in Node?**
  Between the read and the write, another server can read the same value. Both sell the "last" phone. `tests/negative-control.test.js` shows exactly that.
- **Why Lua and not `MULTI`/`WATCH`?**
  `MULTI` cannot make decisions on values it reads. `WATCH` aborts on every conflicting write, so under a rush it retries endlessly. Lua does the check and the change in one uninterrupted step.
- **Is it really fair?**
  First come, first served by **server arrival**, with an arrival number per request as an audit trail. It is not click order, and nothing can be without trusting customers' clocks. A lottery is the alternative if fairness to slow networks matters more than immediacy.
- **Redis crashed in the middle of the sale. Now what?**
  While it is down: fail closed (`503`). When it returns: AOF limits loss to about 1 s; the sale is rebuilt from MongoDB automatically; the arrival counter is raised above MongoDB's; the MongoDB sold-count guard blocks any oversell from the lost second.
- **What is the source of truth?**
  Redis for live allocation, MongoDB for money and ownership. Redis decides, MongoDB records; failed recordings are undone; the reconciler repairs drift.
- **Why no MongoDB transactions?**
  The server is standalone, so they are unavailable. Each write is a single-document atomic update, each step is idempotent, and drift is repaired. With a replica set I could add them, but the design does not need them.
- **A payment arrives one second after the hold expired?**
  `410`, an order marked `REFUND_REQUIRED`, `soldCount` unchanged, and the phone is already with the next person in line.
- **The gateway sends the same callback twice? Two different payments for one cart?**
  Same callback: the stored response is replayed (Idempotency-Key) and unique indexes stop a second order. Different payments: the first wins and the second is refunded (`409 DUPLICATE_PAYMENT`).
- **Two servers try to expire the same cart at the same moment?**
  `release.lua` re-checks the expiry and the reservation id atomically; one succeeds, the other does nothing (tested).
- **A late "waitlisted" write reaches MongoDB after the newer "promoted" write?**
  Every write carries an ever-increasing `seq`; MongoDB keeps only the highest, so the stale write is ignored (tested).
- **Why expire carts with a sweeper instead of Redis key expiry events?**
  Expiry events are not delivered if nobody is listening at that instant; the phone would be stuck forever. A sorted set scanned every second cannot miss one.
- **Why does a waitlisted customer get the freed phone before someone clicking right now?**
  FIFO fairness. Promotion happens inside `release.lua`, so the phone never passes through stock where a newcomer could take it.
- **How do you know your tests would catch an oversell?**
  The negative-control test runs a deliberately broken allocator under the same harness, and it oversells.
- **How would you scale to a million users or a thousand products?**
  A waiting room at the edge, more stateless servers, Redis Cluster (keys are already grouped per sale), and stock split into buckets for very hot products.
- **Why is reserve not behind an Idempotency-Key?**
  It is idempotent by nature: one hold per customer, and repeating the request returns the same hold.

---

## 20. How the work was delivered

The system was planned first (architecture, alternatives, API, data model and tests reviewed and approved before any code), then built one feature at a time, each with its own tests:

| Feature | What it added |
|---|---|
| F0 | Project setup: Redis in Docker, Express skeleton, `/health`, fail-closed checks |
| F1 | Schedule and view a sale; Redis clock decides the status |
| F2 | Add to cart: `reserve.lua`, FIFO waitlist, versioned MongoDB writes, concurrency tests |
| F3 | "My reservation status" for polling |
| F4 | Release and promotion: cancel, expiry sweeper, admin sweep |
| F5 | Payments: `confirm.lua`, signed callbacks, idempotency, sold-count guard, refunds |
| F6 | Hardening: rate limits, reconciler, rebuild from MongoDB |
| F7 | Proof: random stress test, negative control, multi-process load test |
| F8 | React demo |
| F9 | Documentation |
| F10 | Adversarial audit: 11 real bugs found by failing tests first, then fixed (partial Redis state, counter behind MongoDB after a restart, double payments, sweeper during a MongoDB outage, replayable callbacks, and more) |
| F11 | Demo tiles follow each customer live |
| F12 | This README |
| F13 | Second audit: Redis clock in the reconciler and rebuild, orphan-hold guard, batched rebuild for huge lines, sold-count guard closes the reservation, accurate failure-callback conflicts, faster graceful shutdown, armed rush cancelled on restart, CI and an optional MongoDB container |

| F14 | Simulator page: any number of phones and customers, winners pay, fail or walk away |
| F15 | Audit fixes, payments and reservations: idempotency never replays a transient `404`, a missed hold heals on the next click, a purchase can never be turned back into a hold, a free unit goes to the head of the line, a waitlist rollback that races a promotion gives the unit back |
| F16 | Audit fixes, recovery: the rebuild swap is conditional and atomic, with a per-sale lock, so a stale rebuild can never overwrite a live sale |
| F17 | Audit fixes, operations: demo routes are opt-in, production refuses default or short secrets, reconciler passes never overlap, Redis failures log their cause |
| F18 | Shop tab (one shopper, checkout pop-up, Order placed), three-tab navigation, new colour scheme |
| F19 | Click a customer in the 20-customer results to act for them |
| F20 | Free-tier deployment config (Render Blueprint, Vercel proxy) |
| F21 | This README brought up to date, with the deployment guide (pushed straight to `main` at the owner's request) |
| F22 | Expiry sweeper releases 20 holds at a time (it crawled on hosted databases) and Simulator **Stop** cancels in-flight requests |
| F23 | Shop shows **Restart the sale** on a used-up sale; **Pay all carts at once** on the 20-customer page and the Simulator (`/api/dev/.../pay-all`) |
| F24 | Simulator lag fix, the line closes when the phones are gone, default outcomes 70% pay / 30% fail, README and solution document refreshed |

From F3 onward each feature is on its own branch with a pull request; the only direct push to `main` is the final README update (F21).

---

## 21. Deploying on free tiers

**Live:** https://carelon-flash-sale.vercel.app (API: https://carelon.onrender.com, health check at `/health`).

```
Browser ──► Vercel (React build)
              │  vercel.json rewrites /api/* ──►  Render (Express)  ──►  Upstash Redis (TLS)
              │                                         └────────────►  MongoDB Atlas M0
```

The client calls relative `/api/...` paths and a Vercel rewrite forwards them to Render, so the browser sees one origin and the server needs no CORS code.

**1. MongoDB Atlas (M0).** Create a cluster and a database user. Under **Network Access** allow `0.0.0.0/0` (Render's free tier has no fixed IP; without it the connection fails with an SSL "internal error"). Copy the `mongodb+srv://` string.

**2. Upstash Redis.** Create a database, turn **Eviction off** (the design relies on `noeviction`), and copy the **TCP** URL, which starts with `rediss://` (two s's, TLS). Not the REST URL.

**3. Render (API).** New → Blueprint with [`render.yaml`](render.yaml), or a Web Service with root directory `flash-sale/server`, build `npm ci`, start `node src/server.js`, health check `/health`. Environment:

| Variable | Value |
|---|---|
| `MONGO_URI`, `REDIS_URL` | the two connection strings above |
| `MONGO_DB` | `flashsale` |
| `ADMIN_KEY`, `PAYMENT_WEBHOOK_SECRET` | long random strings |
| `ENABLE_DEV_ROUTES` | `1` (demo mode) |
| `NODE_ENV` | `development` (see below) |
| `SWEEP_INTERVAL_MS` | `5000` (saves Redis commands) |

> **Demo mode.** Render sets `NODE_ENV=production` by default, and the server refuses to mount `/api/dev` in production however `ENABLE_DEV_ROUTES` is set, so the demo needs `NODE_ENV=development`. Those routes are unauthenticated and can reset the sale, so remove `ENABLE_DEV_ROUTES` when the demo is over. A locked-down deployment uses `NODE_ENV=production` with real secrets and no demo routes; the Shop pay pop-up, the rush and the simulator then stop working.

**4. Vercel (client).** Import the repo with root directory `flash-sale/client` (Vite preset), or run `npx vercel deploy --prod` there. [`vercel.json`](flash-sale/client/vercel.json) holds the `/api` rewrite; set its destination to your Render URL.

**5. Smoke test.** Open the site and press **Restart sale**, then run the 20-customer test through the public URL. It must print exactly `RESERVED: 10   WAITLISTED: 10`, which also proves the Lua scripts work on Upstash:

```bash
cd flash-sale/server
BASE_URL=https://carelon-flash-sale.vercel.app node scripts/demo-20.js
```

**Free-tier limits.** Render sleeps after about 15 idle minutes (the first request then takes up to a minute, and expiry sweeping pauses while it sleeps), so open `/health` before a demo. Upstash's free monthly command quota is used up by open browser tabs, which poll every second, so close them and do not run the large load test there. Keep Render, Upstash and Atlas in the same region, because each request makes three round trips.

