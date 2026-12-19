import { describe, expect, test } from 'vitest';
import { customerName, describeCart, formatDuration, rupees } from './format.js';

describe('formatDuration', () => {
  test.each([
    [0, '0:00'],
    [-5000, '0:00'],
    [9_400, '0:10'], // rounds up: never shows 0:00 while time remains
    [600_000, '10:00'],
    [3_725_000, '1:02:05'],
  ])('%i ms -> %s', (ms, text) => expect(formatDuration(ms)).toBe(text));
});

test('rupees uses Indian digit grouping', () => {
  expect(rupees(1_000_000)).toBe('₹10,000');
  expect(rupees(2_000_000)).toBe('₹20,000');
  expect(rupees(1_000_000_000)).toBe('₹1,00,00,000');
});

test('customerName', () => {
  expect(customerName('u7')).toBe('Customer 7');
  expect(customerName('alice')).toBe('alice');
});

describe('describeCart', () => {
  test('reserved shows the time left', () => {
    expect(describeCart('RESERVED', { timeLeft: '9:41' }).detail).toContain('9:41');
  });
  test('empty cart uses the right plural', () => {
    expect(describeCart('NONE', { holdMinutes: 1 }).detail).toContain('1 minute while');
    expect(describeCart('NONE', { holdMinutes: 10 }).detail).toContain('10 minutes while');
  });
  test('waitlisted shows the position', () => {
    expect(describeCart('WAITLISTED', { position: 3 }).title).toBe("You're number 3 in line");
  });
  test('every final state tells the user what happened to the phone', () => {
    for (const s of ['EXPIRED', 'RELEASED', 'PAYMENT_FAILED', 'CANCELLED']) {
      expect(describeCart(s).detail).toContain('next person in line');
    }
  });
});
