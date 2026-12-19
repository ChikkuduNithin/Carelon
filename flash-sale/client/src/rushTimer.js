/**
 * Waits `ms`, unless `signal` aborts first.
 * Resolves true when the time is up, false when cancelled (the timer is cleared,
 * so nothing fires later). Used to hold the rush clicks until the sale opens.
 */
export function waitForOpen(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    const onAbort = () => {
      clearTimeout(id);
      resolve(false);
    };
    const id = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, Math.max(0, ms));
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
