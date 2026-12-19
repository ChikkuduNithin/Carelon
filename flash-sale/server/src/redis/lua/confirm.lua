--[[
  confirm.lua: payment succeeded -> turn the hold into a purchase.

  Atomic. The checks "is the hold still mine?" and "has it expired?" happen
  in the same step as "mark it bought", so a hold cannot expire (and go to
  someone else) halfway through a confirmation.

  KEYS: 1 holds  2 holdIds  3 buyers  4 seq
  ARGV: 1 userId  2 reservationId

  Returns one of:
    {'CONFIRMED', seq}        hold converted: the unit is now bought
    {'ALREADY_CONFIRMED'}     this exact reservation was already confirmed (gateway retry)
    {'EXPIRED'}               hold still present but its time is up
    {'NOT_HELD'}              no such hold (released, cancelled, or never existed)
]]
local userId, reservationId = ARGV[1], ARGV[2]

local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

-- A retry of a payment we already confirmed: report it, change nothing.
if redis.call('HGET', KEYS[3], userId) == reservationId then
  return {'ALREADY_CONFIRMED'}
end
if redis.call('HGET', KEYS[2], userId) ~= reservationId then
  return {'NOT_HELD'}
end
local heldUntil = tonumber(redis.call('ZSCORE', KEYS[1], userId))
if heldUntil <= now then
  return {'EXPIRED'}
end

-- Move the unit from "held" to "bought". Stock is NOT touched: it was already
-- taken out when the hold was created.
redis.call('ZREM', KEYS[1], userId)
redis.call('HDEL', KEYS[2], userId)
redis.call('HSET', KEYS[3], userId, reservationId)
return {'CONFIRMED', redis.call('INCR', KEYS[4])}
