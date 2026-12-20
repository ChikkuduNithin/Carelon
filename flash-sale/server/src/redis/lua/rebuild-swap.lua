--[[
  rebuild-swap.lua: put a rebuilt sale (staged in private keys) live, ATOMICALLY,
  and ONLY IF nobody else has already made the sale live.

  Why conditional: two app servers (or a boot sync and the reconciler) can both
  notice "this sale's keys are missing" and both rebuild from MongoDB. The first
  swap makes the sale live and customers start reserving. If the second swap then
  ran unconditionally, it would DELETE those live holds and reset stock from its
  older MongoDB snapshot: customers who were told "reserved" would silently lose
  their units. So an automatic rebuild refuses to overwrite a complete sale.
  Only an explicit operator rebuild (force) may.

  KEYS: 1 meta  2 stock  3 holds  4 holdIds  5 waitlist  6 buyers  7 seq
        8 staged holds  9 staged holdIds  10 staged waitlist  11 staged buyers
  ARGV: 1 force ('1' = overwrite a complete sale)  2 stock  3 seq
        4.. meta field, value, field, value, ...

  Returns 1 = swapped in, 0 = skipped (the sale was already complete).
]]
if ARGV[1] ~= '1' and redis.call('EXISTS', KEYS[1]) == 1 and redis.call('EXISTS', KEYS[2]) == 1 then
  return 0
end

redis.call('DEL', KEYS[1], KEYS[2], KEYS[3], KEYS[4], KEYS[5], KEYS[6], KEYS[7])
redis.call('HSET', KEYS[1], unpack(ARGV, 4))
redis.call('SET', KEYS[2], ARGV[2])
redis.call('SET', KEYS[7], ARGV[3])
-- A staged key exists only if it had members (RENAME of a missing key is an error).
-- RENAME keeps the staging TTL, so PERSIST: live keys must never expire.
for i = 1, 4 do
  if redis.call('EXISTS', KEYS[7 + i]) == 1 then
    redis.call('RENAME', KEYS[7 + i], KEYS[2 + i])
    redis.call('PERSIST', KEYS[2 + i])
  end
end
return 1
