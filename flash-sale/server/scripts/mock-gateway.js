/**
 * Pretends to be the payment gateway: sends a SIGNED callback to the server.
 *
 *   node scripts/mock-gateway.js pay  <reservationId>             -> payment succeeded
 *   node scripts/mock-gateway.js fail <reservationId>             -> payment failed
 *   options: --amount 1000000 (paise, default ₹10,000)  --ref pay_123  --base http://localhost:4000
 */
const crypto = require('crypto');
const { parseArgs } = require('node:util');
const config = require('../src/config');
const { sign } = require('../src/payments/signature');

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    amount: { type: 'string', default: '1000000' },
    ref: { type: 'string' },
    base: { type: 'string', default: process.env.BASE_URL || 'http://localhost:4000' },
  },
});

async function main() {
  const [action, reservationId] = positionals;
  if (!['pay', 'fail'].includes(action) || !reservationId) {
    console.error('usage: node scripts/mock-gateway.js <pay|fail> <reservationId> [--amount N] [--ref R]');
    process.exit(2);
  }
  const paymentRef = opts.ref || `pay_${crypto.randomUUID()}`;
  const payload =
    action === 'pay'
      ? { reservationId, paymentRef, amount: Number(opts.amount) }
      : { reservationId, paymentRef, reason: 'card_declined' };
  const raw = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));

  const res = await fetch(`${opts.base}/api/payments/${action === 'pay' ? 'confirm' : 'failure'}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Payment-Timestamp': timestamp,
      'X-Payment-Signature': sign(config.paymentWebhookSecret, timestamp, raw),
      'Idempotency-Key': paymentRef, // one payment = one key, so gateway retries are safe
    },
    body: raw,
  });
  console.log(res.status, JSON.stringify(await res.json(), null, 2));
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
