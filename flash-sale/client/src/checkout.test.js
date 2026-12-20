import { describe, expect, test } from 'vitest';
import { canAdd, cardOk, expiryOk, formatCardNumber, formatExpiry, isValidUpi, journeyStep, luhnOk, newShopperId, paymentProblem } from './checkout.js';

describe('card formatting', () => {
  test('groups digits in fours and caps at 16', () => {
    expect(formatCardNumber('4111111111111111')).toBe('4111 1111 1111 1111');
    expect(formatCardNumber('4111 1111-1111 1111 99')).toBe('4111 1111 1111 1111');
    expect(formatCardNumber('41')).toBe('41');
  });
  test('expiry gets its slash, and 4 becomes 04', () => {
    expect(formatExpiry('1229')).toBe('12/29');
    expect(formatExpiry('12')).toBe('12');
    expect(formatExpiry('4')).toBe('04');
    expect(formatExpiry('1')).toBe('1');
  });
});

describe('validation', () => {
  test('luhn accepts a real test number and rejects a typo', () => {
    expect(luhnOk('4111111111111111')).toBe(true);
    expect(luhnOk('4111111111111112')).toBe(false);
    expect(luhnOk('abc')).toBe(false);
  });
  test('upi id needs a name and a handle', () => {
    expect(isValidUpi('asha@upi')).toBe(true);
    expect(isValidUpi('asha.k-1@okbank')).toBe(true);
    expect(isValidUpi('asha')).toBe(false);
    expect(isValidUpi('@upi')).toBe(false);
  });
  test('a card is good through the end of its month', () => {
    const now = new Date(2026, 11, 20); // 20 Dec 2026
    expect(expiryOk('12/26', now)).toBe(true);
    expect(expiryOk('11/26', now)).toBe(false);
    expect(expiryOk('13/30', now)).toBe(false);
    expect(expiryOk('1/30', now)).toBe(false);
  });
  test('the whole card form', () => {
    const now = new Date(2026, 11, 20);
    const ok = { number: '4111 1111 1111 1111', expiry: '12/29', cvv: '123', name: 'Asha K' };
    expect(cardOk(ok, now)).toBe(true);
    expect(cardOk({ ...ok, cvv: '12' }, now)).toBe(false);
    expect(cardOk({ ...ok, name: ' ' }, now)).toBe(false);
    expect(cardOk({ ...ok, number: '4111 1111 1111 1112' }, now)).toBe(false);
  });
});

describe('journey', () => {
  test('which step the shopper is on', () => {
    expect(journeyStep('NONE', false)).toBe('choose');
    expect(journeyStep('EXPIRED', false)).toBe('choose');
    expect(journeyStep('WAITLISTED', false)).toBe('cart');
    expect(journeyStep('RESERVED', false)).toBe('cart');
    expect(journeyStep('RESERVED', true)).toBe('pay');
    expect(journeyStep('CONFIRMED', false)).toBe('done');
  });
  test('who can add to cart', () => {
    for (const s of ['NONE', 'EXPIRED', 'RELEASED', 'PAYMENT_FAILED', 'CANCELLED']) expect(canAdd(s)).toBe(true);
    for (const s of ['RESERVED', 'WAITLISTED', 'CONFIRMED', 'LOADING']) expect(canAdd(s)).toBe(false);
  });
  test('payment problems read in plain words', () => {
    expect(paymentProblem({ code: 'RESERVATION_EXPIRED', message: 'x' })).toMatch(/time ran out/);
    expect(paymentProblem({ code: 'OTHER', message: 'Server said no' })).toBe('Server said no');
    expect(paymentProblem(undefined)).toMatch(/could not be completed/);
  });
  test('shopper ids are accepted by the backend (letters, digits, dash, underscore)', () => {
    for (const r of [0, 0.5, 0.999999]) expect(newShopperId(() => r)).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
  });
});
