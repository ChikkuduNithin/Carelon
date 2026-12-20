const fs = require('fs');
const path = require('path');

const read = (name) => fs.readFileSync(path.join(__dirname, 'lua', name), 'utf8');

/**
 * Registers our Lua scripts as custom commands on a Redis client.
 * ioredis sends each script once, then calls it by its SHA1 hash (EVALSHA),
 * so the script text is not re-sent on every request.
 *
 * After this: redis.reserveUnit(...), redis.releaseUnit(...), redis.confirmUnit(...)
 */
function registerScripts(redis) {
  redis.defineCommand('reserveUnit', { numberOfKeys: 7, lua: read('reserve.lua') });
  redis.defineCommand('releaseUnit', { numberOfKeys: 6, lua: read('release.lua') });
  redis.defineCommand('confirmUnit', { numberOfKeys: 4, lua: read('confirm.lua') });
  redis.defineCommand('swapRebuilt', { numberOfKeys: 11, lua: read('rebuild-swap.lua') });
  redis.defineCommand('raiseSeqFloor', { numberOfKeys: 1, lua: read('seq-floor.lua') });
}

module.exports = { registerScripts };
