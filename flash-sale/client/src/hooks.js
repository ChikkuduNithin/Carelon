import { useEffect, useRef, useState } from 'react';

/** Calls fn now and then every `ms` while mounted. Skips a tick if the previous call is still running. */
export function usePolling(fn, ms, deps = []) {
  const busy = useRef(false);
  useEffect(() => {
    let alive = true;
    const run = async () => {
      if (busy.current || !alive) return;
      busy.current = true;
      try {
        await fn();
      } finally {
        busy.current = false;
      }
    };
    run();
    const id = setInterval(run, ms);
    return () => {
      alive = false;
      clearInterval(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

/** Re-renders every `ms` and returns Date.now(). Used for countdowns. */
export function useNow(ms = 250) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}
