/** Pure helpers for the checkout pop-up and the shopper journey (unit-tested in checkout.test.js). */

/** "4111111111111111" -> "4111 1111 1111 1111". Keeps digits only, at most 16. */
export function formatCardNumber(raw) {
  return String(raw).replace(/\D/g, '').slice(0, 16).replace(/(.{4})(?=.)/g, '$1 ');
}

/** "1229" -> "12/29". A first digit above 1 gets a leading zero ("4" -> "04"). */
export function formatExpiry(raw) {
  let d = String(raw).replace(/\D/g, '').slice(0, 4);
  if (d.length === 1 && d > '1') d = `0${d}`;
  return d.length > 2 ? `${d.slice(0, 2)}/${d.slice(2)}` : d;
}

/** Luhn checksum: the check every card number carries. */
export function luhnOk(digits) {
  if (!/^\d{12,19}$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let n = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
  }
  return sum % 10 === 0;
}

/** name@bank, e.g. "asha@upi". */
export function isValidUpi(id) {
  return /^[a-zA-Z0-9._-]{2,}@[a-zA-Z]{2,}$/.test(String(id).trim());
}

/** "MM/YY" that has not passed yet (a card is good through the END of its month). */
export function expiryOk(expiry, now = new Date()) {
  const m = /^(\d{2})\/(\d{2})$/.exec(expiry);
  if (!m) return false;
  const month = Number(m[1]);
  const year = 2000 + Number(m[2]);
  if (month < 1 || month > 12) return false;
  return new Date(year, month, 1) > now; // first day of the NEXT month
}

/** Everything the card form needs to be filled in correctly. */
export function cardOk({ number, expiry, cvv, name }, now = new Date()) {
  return luhnOk(String(number).replace(/\s/g, '')) && expiryOk(expiry, now) && /^\d{3}$/.test(cvv) && String(name).trim().length >= 2;
}

const CAN_ADD = ['NONE', 'EXPIRED', 'RELEASED', 'PAYMENT_FAILED', 'CANCELLED'];

/** Can this shopper press "Add to cart" (or "Join the line") right now? */
export function canAdd(cartStatus) {
  return CAN_ADD.includes(cartStatus);
}

/**
 * Which step of the journey the shopper is on: the progress bar at the top.
 *   choose -> cart -> pay -> done
 * Waiting in line counts as "cart": the shopper has asked for a phone.
 */
export function journeyStep(cartStatus, paying) {
  if (cartStatus === 'CONFIRMED') return 'done';
  if (cartStatus === 'RESERVED') return paying ? 'pay' : 'cart';
  if (cartStatus === 'WAITLISTED') return 'cart';
  return 'choose';
}

/** Friendly wording for why a payment could not finish. */
export function paymentProblem(error) {
  switch (error?.code) {
    case 'RESERVATION_EXPIRED':
    case 'HOLD_EXPIRED':
      return 'Your time ran out before the payment finished. In a real shop any charge would be refunded.';
    case 'NETWORK':
      return error.message;
    default:
      return error?.message || 'The payment could not be completed.';
  }
}

/** A shopper id the backend accepts (letters, digits, dash, underscore; 1-64). */
export function newShopperId(random = Math.random) {
  return `you-${Math.floor(random() * 36 ** 6).toString(36).padStart(6, '0')}`;
}
