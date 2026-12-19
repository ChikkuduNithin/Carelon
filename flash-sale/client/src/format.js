/** Pure helpers (unit-tested in format.test.js). */

/** 754000 ms -> "12:34"; 3_725_000 -> "1:02:05"; negative -> "0:00". */
export function formatDuration(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/** 1000000 paise -> "₹10,000" (Indian digit grouping). */
export function rupees(paise) {
  return `₹${(paise / 100).toLocaleString('en-IN')}`;
}

/** Customer ids u1..u20 shown as "Customer 7". */
export function customerName(userId) {
  const m = /^u(\d+)$/.exec(userId);
  return m ? `Customer ${m[1]}` : userId;
}

/**
 * What the shopper should read about their cart, in plain words.
 * Returns { title, detail, tone } where tone drives the colour.
 */
export function describeCart(status, { position, timeLeft, holdMinutes = 10 } = {}) {
  switch (status) {
    case 'NONE':
      return {
        title: 'Your cart is empty',
        detail: `Add the phone to hold it for ${holdMinutes} ${holdMinutes === 1 ? 'minute' : 'minutes'} while you pay.`,
        tone: 'quiet',
      };
    case 'RESERVED':
      return {
        title: 'A phone is in your cart',
        detail: `Pay within ${timeLeft}, or it goes to the next person in line.`,
        tone: 'held',
      };
    case 'WAITLISTED':
      return {
        title: `You're number ${position} in line`,
        detail: 'If someone ahead of you does not pay, the phone moves to your cart automatically.',
        tone: 'waiting',
      };
    case 'CONFIRMED':
      return { title: 'Order confirmed', detail: 'The phone is yours. Happy Diwali.', tone: 'done' };
    case 'EXPIRED':
    case 'RELEASED':
      return { title: 'Your hold ran out', detail: 'The phone went to the next person in line. You can join the line again.', tone: 'quiet' };
    case 'PAYMENT_FAILED':
      return { title: "Payment didn't go through", detail: 'The phone went to the next person in line. You can join the line again.', tone: 'quiet' };
    case 'CANCELLED':
      return { title: 'You removed the phone', detail: 'It went to the next person in line. You can join the line again.', tone: 'quiet' };
    default:
      return { title: 'Checking your cart', detail: '', tone: 'quiet' };
  }
}
