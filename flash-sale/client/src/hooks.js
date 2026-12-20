import { useEffect, useRef, useState } from 'react';
import { api } from './api.js';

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

/**
 * The sale, polled once a second, with the SERVER's clock: `serverNow` is what the
 * countdowns use, because a customer's own clock is often wrong.
 * `withBoard` also loads the dev "who holds each phone" board (the 20-customer page).
 */
export function useSale({ withBoard = false } = {}) {
  const [sale, setSale] = useState(null);
  const [board, setBoard] = useState({ stock: 0, held: [], buyers: [], waitlist: [] });
  const [serverOffset, setServerOffset] = useState(0); // server clock - browser clock
  const [error, setError] = useState(null);
  const now = useNow(250);

  const refresh = async () => {
    const [s, b] = await Promise.all([api.getSale(), withBoard ? api.getBoard() : null]);
    if (s.ok) {
      setSale(s.body);
      setServerOffset(new Date(s.body.serverTime) - Date.now());
      setError(null);
    } else {
      setSale(null);
      setError(s.body.error);
    }
    if (b?.ok) setBoard(b.body);
  };
  usePolling(refresh, 1000);

  return { sale, board, error, setError, serverOffset, serverNow: now + serverOffset, refresh };
}
