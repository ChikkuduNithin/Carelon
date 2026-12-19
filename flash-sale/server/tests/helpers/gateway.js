const crypto = require('crypto');
const request = require('supertest');
const config = require('../../src/config');
const { sign } = require('../../src/payments/signature');

/**
 * Sends a correctly signed gateway callback, like the real gateway would.
 * Override `timestamp` / `signature` to simulate attacks.
 */
function gatewayCall(app, path, payload, { idempotencyKey = crypto.randomUUID(), signature, timestamp } = {}) {
  const raw = JSON.stringify(payload);
  const ts = String(timestamp ?? Math.floor(Date.now() / 1000));
  const req = request(app)
    .post(`/api/payments/${path}`)
    .set('Content-Type', 'application/json')
    .set('X-Payment-Timestamp', ts)
    .set('X-Payment-Signature', signature ?? sign(config.paymentWebhookSecret, ts, raw));
  if (idempotencyKey) req.set('Idempotency-Key', idempotencyKey);
  return req.send(raw);
}

const pay = (app, reservationId, { amount = 1_000_000, paymentRef = `pay_${crypto.randomUUID()}`, ...opts } = {}) =>
  gatewayCall(app, 'confirm', { reservationId, paymentRef, amount }, opts);

const payFail = (app, reservationId, { paymentRef = `pay_${crypto.randomUUID()}`, ...opts } = {}) =>
  gatewayCall(app, 'failure', { reservationId, paymentRef, reason: 'card_declined' }, opts);

module.exports = { gatewayCall, pay, payFail };
