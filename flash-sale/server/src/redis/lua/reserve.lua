--[[
  reserve.lua: "Add to Cart". THE place where a phone is allocated.

  Redis runs a Lua script ATOMICALLY: while this script runs, no other command
  or script runs. So "check stock, then take one" can never interleave between
  two customers. That is why overselling is impossible here.

  KEYS: 1 meta  2 stock  3 holds  4 holdIds  5 waitlist  6 buyers  7 seq
  ARGV: 1 userId  2 reservationId (a fresh UUID made by Node; used only if a unit is reserved)

  Returns one of:
    {'RESERVED', reservationId, expiresAtMs, seq}
    {'ALREADY_RESERVED', reservationId, expiresAtMs, seq} same user clicked again: same hold back.
                                                          seq = the sale's latest decision number, so Node can
                                                          re-record a hold MongoDB missed (self-healing)
    {'HOLD_EXPIRED'}                                      their hold ran out; the sweeper frees it within ~1 s
    {'WAITLISTED', position, seq [, promotedUserId, promotedReservationId, expiresAtMs]}
                                                          the optional tail appears only when a unit was free while
                                                          people were already waiting: it goes to the HEAD of the
                                                          line, and this customer queues behind (FIFO fairness)
    {'ALREADY_WAITLISTED', position}
    {'NOT_STARTED', startAtMs} | {'ENDED', endAtMs}
    {'ALREADY_PURCHASED'} | {'SOLD_OUT'}
    {'SALE_NOT_FOUND'}                                    no Redis state for this sale at all
    {'STATE_MISSING'}                                     partial state (evicted/lost key): refuse, change nothing
]]
local userId = ARGV[1]
local newReservationId = ARGV[2]

-- One clock for every app server: Redis's own.
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

if redis.call('EXISTS', KEYS[1]) == 0 then
  return {'SALE_NOT_FOUND'}
end
local meta = redis.call('HMGET', KEYS[1], 'startAtMs', 'endAtMs', 'holdTtlMs', 'maxWaitlist')
local startAt, endAt = tonumber(meta[1]), tonumber(meta[2])
local holdTtl, maxWaitlist = tonumber(meta[3]), tonumber(meta[4])
local stockRaw = redis.call('GET', KEYS[2])
-- Partial state (a key evicted or lost): refuse, BEFORE changing anything.
-- Treating a missing stock key as 0 would silently waitlist everyone.
if not (startAt and endAt and holdTtl and maxWaitlist and stockRaw) then
  return {'STATE_MISSING'}
end

-- 1. Sale window. Requests before 12:00:00.000 are rejected, not queued,
--    so clicking early gives no advantage.
if now < startAt then return {'NOT_STARTED', startAt} end
if now >= endAt then return {'ENDED', endAt} end

-- 2. One phone per customer.
if redis.call('HEXISTS', KEYS[6], userId) == 1 then
  return {'ALREADY_PURCHASED'}
end

-- 3. Duplicate click / retry: return what this customer already has.
local heldUntil = redis.call('ZSCORE', KEYS[3], userId)
if heldUntil then
  -- Expired but not swept yet: do not hand back a dead hold as if it were valid.
  if tonumber(heldUntil) <= now then
    return {'HOLD_EXPIRED'}
  end
  return {'ALREADY_RESERVED', redis.call('HGET', KEYS[4], userId), tonumber(heldUntil), tonumber(redis.call('GET', KEYS[7]) or '0')}
end
local rank = redis.call('ZRANK', KEYS[5], userId)
if rank then
  return {'ALREADY_WAITLISTED', rank + 1}
end

-- 4. New request: stamp it with its arrival number (audit trail of the order).
local seq = redis.call('INCR', KEYS[7])

-- 5. A unit is free.
local stock = tonumber(stockRaw)
if stock > 0 then
  -- Fairness guard. Normally a free unit and a waiting customer never exist
  -- together (release.lua hands a freed unit straight to the head of the line).
  -- If state was ever repaired into that shape, a newcomer must NOT jump the
  -- queue: the unit goes to the head, and the newcomer joins the back.
  local head = redis.call('ZPOPMIN', KEYS[5])
  if head[1] then
    local expiresAt = now + holdTtl
    redis.call('DECR', KEYS[2])
    redis.call('ZADD', KEYS[3], expiresAt, head[1])
    redis.call('HSET', KEYS[4], head[1], newReservationId)
    -- Popping the head freed a slot, so the newcomer always fits.
    redis.call('ZADD', KEYS[5], seq, userId)
    return {'WAITLISTED', redis.call('ZRANK', KEYS[5], userId) + 1, seq, head[1], newReservationId, expiresAt}
  end
  redis.call('DECR', KEYS[2])
  local expiresAt = now + holdTtl
  redis.call('ZADD', KEYS[3], expiresAt, userId)
  redis.call('HSET', KEYS[4], userId, newReservationId)
  return {'RESERVED', newReservationId, expiresAt, seq}
end

-- 6. No unit free: join the back of the FIFO waitlist (score = arrival number).
if redis.call('ZCARD', KEYS[5]) >= maxWaitlist then
  return {'SOLD_OUT'}
end
redis.call('ZADD', KEYS[5], seq, userId)
return {'WAITLISTED', redis.call('ZRANK', KEYS[5], userId) + 1, seq}
