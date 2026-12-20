/** Pure helpers for the simulator page (unit-tested in simulation.test.js). */

export const LIMITS = {
  phones: { min: 1, max: 500 },
  customers: { min: 1, max: 1000 },
  startIn: { min: 0, max: 60 },
};

/** Parses a typed value and keeps it inside [min, max]. Empty or junk becomes `min`. */
export function clampInt(value, { min, max }) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

/** Customer ids u1..uN, the same ids the rest of the app uses. */
export function customerIds(count) {
  return Array.from({ length: count }, (_, i) => `u${i + 1}`);
}

/**
 * Splits the customers who won a phone into who pays, whose payment fails and
 * who walks away (their hold expires and the phone moves to the line).
 * Percentages are of the winners; pay + fail never exceeds 100.
 */
export function splitWinners(winners, payPct, failPct) {
  const pay = Math.min(winners.length, Math.round((winners.length * payPct) / 100));
  const fail = Math.min(winners.length - pay, Math.round((winners.length * failPct) / 100));
  return {
    pay: winners.slice(0, pay),
    fail: winners.slice(pay, pay + fail),
    walk: winners.slice(pay + fail),
  };
}

/** Where one customer stands right now, read from the live board. */
export function customerState(user, board) {
  if (board.buyers.includes(user)) return 'paid';
  if (board.held.some((h) => h.userId === user)) return 'won';
  if (board.waitlist.includes(user)) return 'line';
  return 'out';
}

/** Counts what the click responses said: got a phone, joined the line, turned away. */
export function tallyClicks(results) {
  let won = 0;
  let lined = 0;
  for (const r of results) {
    if (r.status === 201 || r.status === 200) won += 1;
    else if (r.status === 202) lined += 1;
  }
  return { won, lined, turnedAway: results.length - won - lined };
}

/**
 * What one promoted customer does, from a random number in [0, 1).
 * pay% pay, then fail% fail, everyone else walks away and lets the hold run out.
 */
export function decideOutcome(roll, payPct, failPct) {
  const r = roll * 100;
  if (r < payPct) return 'pay';
  if (r < payPct + failPct) return 'fail';
  return 'walk';
}

/** Customers holding a phone that the simulator has not acted for yet (people just promoted from the line). */
export function newlyHeld(board, handled) {
  return board.held.map((h) => h.userId).filter((u) => !handled.has(u));
}

/** Everyone pays once the line has fewer than `threshold` people. 0 turns the rule off. */
export function everyonePays(waitlistLength, threshold) {
  return threshold > 0 && waitlistLength < threshold;
}
