--[[
  reserve.lua: "Add to Cart". THE place where a phone is allocated.

  Redis runs a Lua script ATOMICALLY: while this script runs, no other command
  or script runs. So "check stock, then take one" can never interleave between
  two customers. That is why overselling is impossible here.

  KEYS: 1 meta  2 stock  3 holds  4 holdIds  5 waitlist  6 buyers  7 seq
  ARGV: 1 userId  2 reservationId (a fresh UUID made by Node; used only if a unit is reserved)

  Returns one of:
    {'RESERVED', reservationId, expiresAtMs, seq}
    {'ALREADY_RESERVED', reservationId, expiresAtMs}     same user clicked again: same hold back
    {'WAITLISTED', position, seq}
    {'ALREADY_WAITLISTED', position}
    {'NOT_STARTED', startAtMs} | {'ENDED', endAtMs}
    {'ALREADY_PURCHASED'} | {'SOLD_OUT'} | {'SALE_NOT_FOUND'}
]]
local userId = ARGV[1]
local newReservationId = ARGV[2]

-- One clock for every app server: Redis's own.
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local meta = redis.call('HMGET', KEYS[1], 'startAtMs', 'endAtMs', 'holdTtlMs', 'maxWaitlist')
if not meta[1] then
  return {'SALE_NOT_FOUND'}
end
local startAt, endAt = tonumber(meta[1]), tonumber(meta[2])
local holdTtl, maxWaitlist = tonumber(meta[3]), tonumber(meta[4])

-- 1. Sale window. Requests before 12:00:00.000 are rejected, not queued,
--    so clicking early gives no advantage.
if now < startAt then return {'NOT_STARTED', startAt} end
if now >= endAt then return {'ENDED', endAt} end

-- 2. One phone per customer.
if redis.call('SISMEMBER', KEYS[6], userId) == 1 then
  return {'ALREADY_PURCHASED'}
end

-- 3. Duplicate click / retry: return what this customer already has.
local heldUntil = redis.call('ZSCORE', KEYS[3], userId)
if heldUntil then
  return {'ALREADY_RESERVED', redis.call('HGET', KEYS[4], userId), tonumber(heldUntil)}
end
local rank = redis.call('ZRANK', KEYS[5], userId)
if rank then
  return {'ALREADY_WAITLISTED', rank + 1}
end

-- 4. New request: stamp it with its arrival number (audit trail of the order).
local seq = redis.call('INCR', KEYS[7])

-- 5. A unit is free: take it.
local stock = tonumber(redis.call('GET', KEYS[2]) or '0')
if stock > 0 then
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
