--[[
  release.lua: give a held unit back. Used when a hold expires, a payment
  fails, a customer cancels, or to undo a reservation MongoDB could not record.

  Atomic, like reserve.lua. The freed unit goes STRAIGHT to the first person on
  the waitlist inside this same script, so a brand-new request can never
  "steal" it in between: that is the FIFO waitlist guarantee.

  KEYS: 1 meta  2 stock  3 holds  4 holdIds  5 waitlist  6 seq
  ARGV: 1 userId  2 reservationId (must match the current hold)
        3 promotedReservationId (fresh UUID from Node; used only if someone is promoted)
        4 expiredOnly ('1' = release ONLY if the hold has really expired; used by the sweeper)

  Returns one of:
    {'STATE_MISSING'}                            meta or stock key missing: nothing changed
    {'NOOP'}                                     no such hold (already released, paid, wrong id, or not expired yet)
    {'RELEASED', seq}                            unit returned to stock
    {'PROMOTED', seq, promotedUserId, promotedReservationId, expiresAtMs}
]]
local userId = ARGV[1]

local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

-- Validate state BEFORE any change: with meta or stock missing we cannot
-- decide between "promote" and "return to stock" (and INCR on a missing
-- stock key would invent a stock of 1).
local meta = redis.call('HMGET', KEYS[1], 'endAtMs', 'holdTtlMs')
local endAt, holdTtl = tonumber(meta[1]), tonumber(meta[2])
if not (endAt and holdTtl) or redis.call('EXISTS', KEYS[2]) == 0 then
  return {'STATE_MISSING'}
end

-- Only the CURRENT hold can be released. A late or replayed call carrying an
-- old reservationId does nothing. This makes release safe to call many times.
if redis.call('HGET', KEYS[4], userId) ~= ARGV[2] then
  return {'NOOP'}
end
-- The sweeper re-checks expiry HERE, inside the atomic script, not in Node,
-- so it can never release a hold that is still valid.
if ARGV[4] == '1' then
  local heldUntil = tonumber(redis.call('ZSCORE', KEYS[3], userId))
  if heldUntil and heldUntil > now then
    return {'NOOP'}
  end
end
redis.call('ZREM', KEYS[3], userId)
redis.call('HDEL', KEYS[4], userId)

local seq = redis.call('INCR', KEYS[6])

-- Hand the unit to the head of the waitlist (only while the sale is running).
if now < endAt then
  local head = redis.call('ZPOPMIN', KEYS[5])
  if head[1] then
    local promotedUser = head[1]
    local expiresAt = now + holdTtl
    redis.call('ZADD', KEYS[3], expiresAt, promotedUser)
    redis.call('HSET', KEYS[4], promotedUser, ARGV[3])
    return {'PROMOTED', seq, promotedUser, ARGV[3], expiresAt}
  end
end

-- Nobody waiting (or sale over): the unit goes back into stock.
redis.call('INCR', KEYS[2])
return {'RELEASED', seq}
