const crypto = require('crypto');

/**
 * Payment gateways sign their callbacks (the Stripe pattern):
 *   X-Payment-Timestamp: <unix seconds>
 *   X-Payment-Signature: hex HMAC-SHA256(secret, "<timestamp>.<raw body>")
 *
 * - Only someone with the shared secret can produce a valid signature, so a
 *   customer cannot call /payments/confirm and "pay" for free.
 * - The timestamp is INSIDE the signed text, so it cannot be changed, and
 *   callbacks older than 5 minutes are rejected: a captured request cannot be
 *   replayed later. (Replays inside the window are harmless: every payment
 *   step is idempotent.)
 */
const TOLERANCE_SEC = 300;

function sign(secret, timestamp, rawBody) {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

/** Returns null if valid, otherwise the reason: 'MISSING' | 'EXPIRED' | 'MISMATCH'. */
function checkSignature(secret, rawBody, timestamp, signature, nowSec = Math.floor(Date.now() / 1000)) {
  if (!/^\d{1,12}$/.test(timestamp || '') || !/^[0-9a-f]{64}$/.test(signature || '')) return 'MISSING';
  if (Math.abs(nowSec - Number(timestamp)) > TOLERANCE_SEC) return 'EXPIRED';
  const expected = Buffer.from(sign(secret, timestamp, rawBody), 'hex');
  return crypto.timingSafeEqual(expected, Buffer.from(signature, 'hex')) ? null : 'MISMATCH';
}

module.exports = { sign, checkSignature, TOLERANCE_SEC };
