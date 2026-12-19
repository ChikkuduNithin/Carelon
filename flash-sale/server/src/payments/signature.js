const crypto = require('crypto');

/**
 * Payment gateways sign their callbacks: signature = HMAC-SHA256(secret, raw body).
 * Only someone who knows the shared secret can produce a valid signature, so
 * a customer cannot call /payments/confirm themselves and "pay" for free.
 */
function sign(secret, rawBody) {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

function isValidSignature(secret, rawBody, signature) {
  if (typeof signature !== 'string' || !/^[0-9a-f]{64}$/.test(signature)) return false;
  return crypto.timingSafeEqual(Buffer.from(sign(secret, rawBody), 'hex'), Buffer.from(signature, 'hex'));
}

module.exports = { sign, isValidSignature };
