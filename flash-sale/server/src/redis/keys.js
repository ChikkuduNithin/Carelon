/**
 * Every Redis key for one sale.
 *
 * The "{saleId}" in braces is a Redis Cluster *hash tag*: only the part inside
 * the braces decides which cluster node stores the key. So all keys of one sale
 * live together, which a Lua script needs (one script may only touch keys
 * stored on one node). On a single Redis server it changes nothing.
 */
function saleKeys(saleId) {
  const prefix = `sale:{${saleId}}`;
  return {
    meta: `${prefix}:meta`, //         HASH   sale settings (times, prices, stock size)
    stock: `${prefix}:stock`, //       STRING units free to reserve right now
    holds: `${prefix}:holds`, //       ZSET   userId -> hold expiry (ms)        [F2]
    holdIds: `${prefix}:holdIds`, //   HASH   userId -> reservationId           [F2]
    waitlist: `${prefix}:waitlist`, // ZSET   userId -> arrival sequence        [F2]
    buyers: `${prefix}:buyers`, //     HASH   userId -> paid reservationId      [F5]
    seq: `${prefix}:seq`, //           STRING arrival counter                   [F2]
    rebuildLock: `${prefix}:rebuild-lock`, // STRING token of the server rebuilding this sale (expires)
  };
}

module.exports = { saleKeys };
