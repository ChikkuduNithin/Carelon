import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { waitForOpen } from './rushTimer.js';

describe('waitForOpen (the armed rush timer)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test('resolves true when the sale opens', async () => {
    const p = waitForOpen(5000, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(5000);
    await expect(p).resolves.toBe(true);
  });

  test('restart/unmount while armed: resolves false at once and the timer never fires', async () => {
    const ctrl = new AbortController();
    const fired = vi.fn();
    const p = waitForOpen(60_000, ctrl.signal).then((ok) => {
      if (ok) fired();
      return ok;
    });
    await vi.advanceTimersByTimeAsync(1000);
    ctrl.abort(); // Restart sale changed startAt, or the panel unmounted
    await expect(p).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(0); // the pending setTimeout was cleared
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fired).not.toHaveBeenCalled();
  });

  test('an already-cancelled signal never arms a timer', async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(waitForOpen(1000, ctrl.signal)).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
