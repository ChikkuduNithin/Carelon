import { describe, expect, it } from 'vitest';
import { clampInt, customerIds, customerState, decideOutcome, everyonePays, newlyHeld, splitWinners, tallyClicks, LIMITS } from './simulation.js';

describe('clampInt', () => {
  it('keeps values inside the limits', () => {
    expect(clampInt('250', LIMITS.phones)).toBe(250);
    expect(clampInt('9999', LIMITS.phones)).toBe(500);
    expect(clampInt('0', LIMITS.phones)).toBe(1);
    expect(clampInt('', LIMITS.customers)).toBe(1);
    expect(clampInt('abc', LIMITS.customers)).toBe(1);
    expect(clampInt('12.6', LIMITS.customers)).toBe(13);
  });
});

describe('customerIds', () => {
  it('builds u1..uN', () => {
    expect(customerIds(3)).toEqual(['u1', 'u2', 'u3']);
  });
});

describe('splitWinners', () => {
  const w = Array.from({ length: 10 }, (_, i) => `u${i + 1}`);
  it('splits by percentage and the rest walk away', () => {
    const s = splitWinners(w, 60, 20);
    expect([s.pay.length, s.fail.length, s.walk.length]).toEqual([6, 2, 2]);
  });
  it('never uses a winner twice', () => {
    const s = splitWinners(w, 100, 100);
    expect(new Set([...s.pay, ...s.fail, ...s.walk]).size).toBe(10);
    expect(s.pay.length).toBe(10);
  });
  it('handles no winners', () => {
    expect(splitWinners([], 50, 50)).toEqual({ pay: [], fail: [], walk: [] });
  });
});

describe('customerState', () => {
  const board = { buyers: ['u1'], held: [{ userId: 'u2' }], waitlist: ['u3'] };
  it('reads the live board', () => {
    expect(customerState('u1', board)).toBe('paid');
    expect(customerState('u2', board)).toBe('won');
    expect(customerState('u3', board)).toBe('line');
    expect(customerState('u4', board)).toBe('out');
  });
});

describe('tallyClicks', () => {
  it('counts each kind of answer', () => {
    expect(tallyClicks([{ status: 201 }, { status: 202 }, { status: 429 }, { status: 200 }])).toEqual({ won: 2, lined: 1, turnedAway: 1 });
  });
});

describe('decideOutcome', () => {
  it('maps a roll onto pay, fail and walk', () => {
    expect(decideOutcome(0.0, 60, 20)).toBe('pay');
    expect(decideOutcome(0.59, 60, 20)).toBe('pay');
    expect(decideOutcome(0.6, 60, 20)).toBe('fail');
    expect(decideOutcome(0.79, 60, 20)).toBe('fail');
    expect(decideOutcome(0.8, 60, 20)).toBe('walk');
    expect(decideOutcome(0.99, 100, 0)).toBe('pay');
  });
});

describe('newlyHeld', () => {
  it('returns only holders not handled yet', () => {
    const board = { held: [{ userId: 'u1' }, { userId: 'u2' }, { userId: 'u3' }] };
    expect(newlyHeld(board, new Set(['u1', 'u3']))).toEqual(['u2']);
  });
});

describe('everyonePays', () => {
  it('is off at 0 and on when the line is shorter than the threshold', () => {
    expect(everyonePays(5, 0)).toBe(false);
    expect(everyonePays(9, 10)).toBe(true);
    expect(everyonePays(10, 10)).toBe(false);
  });
});
