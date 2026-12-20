import { useState } from 'react';
import { api } from './api.js';
import { usePolling, useSale } from './hooks.js';
import { formatDuration, rupees } from './format.js';
import { canAdd, journeyStep, newShopperId } from './checkout.js';
import TopBar from './components/TopBar.jsx';
import PhoneArt from './components/PhoneArt.jsx';
import CheckoutModal from './components/CheckoutModal.jsx';
import OrderPlaced from './components/OrderPlaced.jsx';
import RestartPanel from './components/RestartPanel.jsx';

const STORAGE_KEY = 'flashsale.shopper';
const STEPS = [
  { id: 'choose', label: 'Choose' },
  { id: 'cart', label: 'Cart' },
  { id: 'pay', label: 'Pay' },
  { id: 'done', label: 'Order placed' },
];

function loadShopper() {
  try {
    return localStorage.getItem(STORAGE_KEY) || null;
  } catch {
    return null;
  }
}
function freshShopper() {
  const id = newShopperId();
  try {
    localStorage.setItem(STORAGE_KEY, id);
  } catch {
    /* private mode: the shopper lasts until the page is reloaded */
  }
  return id;
}

/** How many of the phones are still free: a row of marigold dots, one per phone. */
function Availability({ sale }) {
  const total = sale.totalStock;
  const free = Math.max(0, Math.min(total, sale.availableStock));
  const text =
    sale.status === 'UPCOMING' ? `${total} phones on sale` : free > 0 ? `${free} of ${total} left` : `All ${total} are in carts`;
  return (
    <div className="avail">
      {total <= 24 && (
        <ol className="avail__dots" aria-hidden="true">
          {Array.from({ length: total }, (_, i) => (
            <li key={i} className={i < free ? 'is-free' : ''} />
          ))}
        </ol>
      )}
      <p className="avail__text" aria-live="polite">{text}</p>
      {sale.waitlistLength > 0 && <p className="avail__line">{sale.waitlistLength} waiting in line</p>}
    </div>
  );
}

/** The individual experience: one shopper, one phone, from the product page to "Order placed". */
export default function Shop() {
  const { sale, error, setError, serverNow, refresh } = useSale();
  const [shopper, setShopper] = useState(() => loadShopper() || freshShopper());
  const [cart, setCart] = useState({ status: 'LOADING' });
  const [order, setOrder] = useState(null);
  const [payingFor, setPayingFor] = useState(null); // reservationId being paid in the pop-up
  const paying = payingFor !== null;
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);

  const loadCart = async () => {
    const r = await api.myStatus(shopper);
    if (r.ok) setCart(r.body);
    else if (r.body.error?.code === 'NO_RESERVATION') setCart({ status: 'NONE' });
  };
  // A shopper in line learns they were promoted by polling this.
  usePolling(loadCart, 1500, [shopper]);

  const left = cart.expiresAt ? new Date(cart.expiresAt) - serverNow : 0;
  const step = journeyStep(cart.status, paying);
  const opensIn = sale ? new Date(sale.startAt) - serverNow : 0;
  const notOpen = sale && sale.status === 'UPCOMING' && opensIn > 0;
  const ended = sale?.status === 'ENDED';
  const soldOut = sale?.status === 'SOLD_OUT';

  const add = async () => {
    setBusy(true);
    setMessage(null);
    const r = await api.reserve(shopper);
    if (!r.ok) setMessage(r.body.error?.message || `Request failed (${r.status})`);
    await loadCart();
    refresh();
    setBusy(false);
  };

  const remove = async () => {
    setBusy(true);
    const r = await api.cancel(shopper, cart.reservationId);
    if (!r.ok) setMessage(r.body.error?.message || `Request failed (${r.status})`);
    await loadCart();
    refresh();
    setBusy(false);
  };

  const paid = (body) => {
    setPayingFor(null);
    setOrder({ orderId: body.orderId, placedAt: Date.now() });
    setCart({ status: 'CONFIRMED', orderId: body.orderId }); // no flash of the product page while the status reloads
    loadCart();
    refresh();
  };
  const closeCheckout = () => {
    setPayingFor(null);
    loadCart();
    refresh();
  };

  // The demo sale was already used up (sold out or ended): the useful first move is a fresh one.
  const startFresh = async () => {
    setBusy(true);
    setMessage(null);
    const r = await api.resetSale({ startInSec: 10, holdTtlSec: 600, totalStock: 10 });
    if (!r.ok) setMessage(r.body.error?.message || `Request failed (${r.status})`);
    else newShopper();
    refresh();
    setBusy(false);
  };

  const newShopper = () => {
    setShopper(freshShopper());
    setCart({ status: 'LOADING' });
    setOrder(null);
    setMessage(null);
  };

  const confirmed = cart.status === 'CONFIRMED';
  const placed = confirmed ? { orderId: cart.orderId, ...order } : null;

  return (
    <div className="page">
      <TopBar current="shop" />

      {error && !sale && (
        <div className="notice" role="alert">
          <p>{error.code === 'SALE_NOT_FOUND' ? 'No sale is scheduled yet. Start one at the bottom of this page.' : error.message}</p>
        </div>
      )}

      {sale && (
        <>
          <ol className="steps" aria-label="Your progress">
            {STEPS.map((s) => (
              <li key={s.id} className="steps__item" aria-current={s.id === step ? 'step' : undefined} data-state={s.id === step ? 'now' : STEPS.findIndex((x) => x.id === s.id) < STEPS.findIndex((x) => x.id === step) ? 'past' : 'next'}>
                {s.label}
              </li>
            ))}
          </ol>

          {confirmed && placed ? (
            <OrderPlaced sale={sale} order={placed} onNewShopper={newShopper} />
          ) : (
            <main className="shop">
              <div className="shop__art">
                <PhoneArt discountPct={sale.discountPct} />
              </div>

              <section className="shop__buy" aria-labelledby="product-title">
                <p className="shop__deal">Diwali Mega Sale · 12:00 PM</p>
                <h1 id="product-title">{sale.product.name}</h1>
                <p className="shop__price">
                  <strong>{rupees(sale.salePrice)}</strong>
                  <del>{rupees(sale.originalPrice)}</del>
                  <span className="offer__off">{sale.discountPct}% off</span>
                </p>
                <Availability sale={sale} />

                <div className={`buybox buybox--${cart.status === 'RESERVED' ? 'held' : cart.status === 'WAITLISTED' ? 'waiting' : 'idle'}`} aria-live="polite">
                  {cart.status === 'LOADING' && <p className="buybox__quiet">Checking your cart…</p>}

                  {canAdd(cart.status) && (
                    <>
                      {['EXPIRED', 'RELEASED'].includes(cart.status) && <p className="buybox__note">Your hold ran out and the phone went to the next person. You can try again.</p>}
                      {cart.status === 'PAYMENT_FAILED' && <p className="buybox__note">Your payment did not go through and the phone went to the next person. You can try again.</p>}
                      {cart.status === 'CANCELLED' && <p className="buybox__note">You removed the phone from your cart.</p>}
                      {notOpen ? (
                        <>
                          <button className="btn btn--primary btn--wide" disabled>Opens in {formatDuration(opensIn)}</button>
                          <p className="buybox__quiet">You can&rsquo;t add it before the sale opens. Everyone starts together.</p>
                        </>
                      ) : (
                        <>
                          {ended || soldOut ? (
                            <>
                              <button className="btn btn--primary btn--wide" disabled={busy} onClick={startFresh}>Restart the sale</button>
                              <p className="buybox__quiet">
                                {ended ? 'This demo sale has ended.' : 'Every phone is already in a cart.'} Restart it for 10 fresh phones that open in 10 seconds.
                              </p>
                              {soldOut && !ended && (
                                <button className="btn btn--plain" disabled={busy} onClick={add}>Or join the line</button>
                              )}
                            </>
                          ) : (
                            <button className="btn btn--primary btn--wide" disabled={busy} onClick={add}>Add to cart</button>
                          )}
                        </>
                      )}
                    </>
                  )}

                  {cart.status === 'RESERVED' && (
                    <>
                      <p className="buybox__title">A phone is in your cart</p>
                      <p className="buybox__clock" role="timer" aria-label="Time left to pay">{formatDuration(left)}</p>
                      <p className="buybox__quiet">Pay before the clock runs out, or the phone goes to the next person in line.</p>
                      <button className="btn btn--primary btn--wide" disabled={busy || left <= 0} onClick={() => setPayingFor(cart.reservationId)}>
                        {paying ? 'Paying…' : `Pay ${rupees(sale.salePrice)}`}
                      </button>
                      <button className="btn btn--plain" disabled={busy} onClick={remove}>Remove from cart</button>
                    </>
                  )}

                  {cart.status === 'WAITLISTED' && (
                    <>
                      <p className="buybox__title">You&rsquo;re number {cart.position} in line</p>
                      <p className="buybox__quiet">When a phone frees up, the first person in line gets it. This page updates by itself.</p>
                    </>
                  )}

                  {message && <p className="buybox__error" role="alert">{message}</p>}
                </div>

                <p className="shop__who">
                  Shopping as <b>you</b> <span className="shop__id">({shopper})</span>{' '}
                  <button className="btn btn--plain btn--tiny" onClick={newShopper}>Switch to a new shopper</button>
                </p>
              </section>
            </main>
          )}
        </>
      )}

      {sale && paying && (
        <CheckoutModal
          sale={sale}
          user={shopper}
          reservationId={payingFor}
          left={left}
          onPaid={paid}
          onLeave={closeCheckout}
          onFailed={() => { loadCart(); refresh(); }}
        />
      )}

      <RestartPanel onError={setError} onRestarted={newShopper} />
    </div>
  );
}
