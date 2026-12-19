/** Redis TIME returns [seconds, microseconds] as strings. Converts to epoch milliseconds. */
function redisTimeToMs([sec, micro]) {
  return Number(sec) * 1000 + Math.floor(Number(micro) / 1000);
}

module.exports = { redisTimeToMs };
