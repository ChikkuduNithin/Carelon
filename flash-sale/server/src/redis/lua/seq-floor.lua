--[[
  seq-floor.lua: make sure the sale's decision counter is at least ARGV[1].

  Why: every MongoDB reservation write carries the Redis seq and is ignored
  unless it is HIGHER than the stored one. If Redis restarts from its AOF and
  lost the last second of INCRs, its counter can fall BELOW what MongoDB has
  already seen, and new decisions would be silently ignored by MongoDB.
  Done atomically, so a concurrent INCR is never overwritten with a lower value.

  KEYS: 1 seq    ARGV: 1 floor
  Returns 1 if raised, 0 if it was already high enough.
]]
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
local floor = tonumber(ARGV[1])
if current < floor then
  redis.call('SET', KEYS[1], floor)
  return 1
end
return 0
