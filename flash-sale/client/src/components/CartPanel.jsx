import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { usePolling } from '../hooks.js';
import { customerName, describeCart, formatDuration, rupees } from '../format.js';

const CUSTOMERS = Array.from({ length: 20 }, (_, i) => `u${i + 1}`);

/** One shopper's view: pick who you are, add to cart, see your place, pay. */
export default function CartPanel({ sale, serverNow, user, onUserChange }) {
  const [cart, setCart] = useState({ status: 'LOADING' });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);

  // A different customer (picked here, or clicked in the rush results): start from a clean view.
  useEffect(() => {
    setCart({ status: 'LOADING' });
    setMessage(null);
  }, [user]);

  const refresh = async () => {
    const r = await api.myStatus(user);
    if (r.ok) setCart(r.body);
    else if (r.body.error?.code === 'NO_RESERVATION') setCart({ status: 'NONE' });
  };
  // Waitlisted shoppers learn about a promotion by polling this endpoint.
  usePolling(refresh, 1500, [user]);

  const act = async (fn) => {
    setBusy(true);
    setMessage(null);
    const r = await fn();
    if (!r.ok) setMessage(r.body.error?.message || `Request failed (${r.status})`);
    await refresh();
    setBusy(false);
  };

  const left = cart.expiresAt ? new Date(cart.expiresAt) - serverNow : 0;
  const view = describeCart(cart.status, {
    position: cart.position,
    timeLeft: formatDuration(left),
    holdMinutes: Math.round(sale.holdTtlSec / 60) || 1,
  });
  const canJoin = ['NONE', 'EXPIRED', 'RELEASED', 'PAYMENT_FAILED', 'CANCELLED'].includes(cart.status);

  return (
    <section className="panel cart" aria-labelledby="cart-title">
      <h2 id="cart-title" tabIndex={-1}>{customerName(user)}&rsquo;s cart</h2>
      <label className="field">
        <span>Shopping as</span>
        <select value={user} onChange={(e) => onUserChange(e.target.value)}>
          {CUSTOMERS.map((u) => (
            <option key={u} value={u}>{customerName(u)}</option>
          ))}
        </select>
      </label>

      <div className={`cart__state cart__state--${view.tone}`} aria-live="polite">
        <p className="cart__title">{view.title}</p>
        {cart.status === 'RESERVED' && <p className="cart__clock">{formatDuration(left)}</p>}
        <p className="cart__detail">{view.detail}</p>
      </div>

      <div className="cart__actions">
        {canJoin && (
          <button className="btn btn--primary" disabled={busy || sale.status === 'ENDED'} onClick={() => act(() => api.reserve(user))}>
            Add to cart
          </button>
        )}
        {cart.status === 'RESERVED' && (
          <>
            <button className="btn btn--primary" disabled={busy} onClick={() => act(() => api.pay(user, cart.reservationId, 'success'))}>
              Pay {rupees(sale.salePrice)}
            </button>
            <button className="btn" disabled={busy} onClick={() => act(() => api.pay(user, cart.reservationId, 'fail'))}>
              Simulate a failed payment
            </button>
            <button className="btn btn--plain" disabled={busy} onClick={() => act(() => api.cancel(user, cart.reservationId))}>
              Remove from cart
            </button>
          </>
        )}
      </div>
      {message && <p className="cart__error" role="alert">{message}</p>}
    </section>
  );
}
