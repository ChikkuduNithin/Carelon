import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { formatDuration, rupees } from '../format.js';
import { cardOk, formatCardNumber, formatExpiry, isValidUpi, paymentProblem } from '../checkout.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * The payment pop-up. A stand-in for a payment gateway's hosted checkout: a UPI
 * or card form, a visible countdown (the cart hold is the payment window), and
 * three ways out: pay, fail, or leave and come back before the clock runs out.
 * It moves no money. "Pay" calls the real confirm flow on the server.
 *
 *   phase: form -> processing -> success | failed
 *   leaving: the "Leave payment?" question, shown over the form
 */
export default function CheckoutModal({ sale, user, reservationId, left, onPaid, onLeave, onFailed }) {
  const [method, setMethod] = useState('upi');
  const [upi, setUpi] = useState('');
  const [card, setCard] = useState({ number: '', expiry: '', cvv: '', name: '' });
  const [phase, setPhase] = useState('form');
  const [leaving, setLeaving] = useState(false);
  const [problem, setProblem] = useState(null);
  const dialog = useRef(null);
  const alive = useRef(true);

  const expired = left <= 0 && phase === 'form';
  const valid = method === 'upi' ? isValidUpi(upi) : cardOk(card);
  const busy = phase === 'processing' || phase === 'success';

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  // Keep the page behind still while the pop-up is open, and give focus to the pop-up.
  useEffect(() => {
    const before = document.activeElement;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    dialog.current?.focus();
    return () => {
      document.body.style.overflow = overflow;
      before?.focus?.();
    };
  }, []);

  const requestLeave = () => {
    if (busy) return;
    if (phase === 'failed' || expired) onLeave();
    else setLeaving(true);
  };

  const onKeyDown = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      if (leaving) setLeaving(false);
      else requestLeave();
    }
    if (e.key === 'Tab') {
      const items = [...dialog.current.querySelectorAll('button:not(:disabled), input, [href]')].filter((n) => n.offsetParent !== null);
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  };

  const submit = async (outcome) => {
    setLeaving(false);
    setPhase('processing');
    await sleep(outcome === 'success' ? 1400 : 800);
    const r = await api.pay(user, reservationId, outcome);
    if (!alive.current) return;
    if (outcome === 'success' && r.ok) {
      setPhase('success');
      await sleep(1100);
      if (alive.current) onPaid(r.body);
      return;
    }
    setProblem(outcome === 'fail' && r.ok ? 'You chose to fail this payment. The phone went back to the next person in line.' : paymentProblem(r.body.error));
    setPhase('failed');
    onFailed();
  };

  const setCardField = (field) => (e) => {
    const raw = e.target.value;
    const value = field === 'number' ? formatCardNumber(raw) : field === 'expiry' ? formatExpiry(raw) : field === 'cvv' ? raw.replace(/\D/g, '').slice(0, 3) : raw;
    setCard((c) => ({ ...c, [field]: value }));
  };

  return (
    <div className="scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) requestLeave(); }}>
      <div className="checkout" role="dialog" aria-modal="true" aria-labelledby="checkout-title" tabIndex={-1} ref={dialog} onKeyDown={onKeyDown}>
        <header className="checkout__head">
          <div>
            <p className="checkout__merchant" id="checkout-title">Diwali Mega Sale</p>
            <p className="checkout__item">{sale.product.name}</p>
          </div>
          <p className="checkout__amount">{rupees(sale.salePrice)}</p>
          <button className="checkout__close" onClick={requestLeave} disabled={busy} aria-label="Close checkout">×</button>
        </header>

        {phase === 'form' && !expired && (
          <p className={`checkout__timer${left < 60_000 ? ' checkout__timer--low' : ''}`} role="timer">
            <span>Time left to pay</span>
            <strong>{formatDuration(left)}</strong>
            <i className="checkout__bar" style={{ '--left': Math.max(0, Math.min(1, left / (sale.holdTtlSec * 1000))) }} />
          </p>
        )}

        {phase === 'form' && !expired && (
          <form className="checkout__body" onSubmit={(e) => { e.preventDefault(); if (valid) submit('success'); }}>
            <div className="checkout__methods" role="tablist" aria-label="Payment method">
              {[['upi', 'UPI'], ['card', 'Card']].map(([id, label]) => (
                <button key={id} type="button" role="tab" aria-selected={method === id} className="checkout__method" onClick={() => setMethod(id)}>
                  {label}
                </button>
              ))}
            </div>

            {method === 'upi' ? (
              <label className="field field--boxed">
                <span>UPI ID</span>
                <input value={upi} onChange={(e) => setUpi(e.target.value)} placeholder="name@bank" autoComplete="off" inputMode="email" autoFocus />
              </label>
            ) : (
              <div className="checkout__card">
                <label className="field field--boxed">
                  <span>Card number</span>
                  <input value={card.number} onChange={setCardField('number')} placeholder="4111 1111 1111 1111" inputMode="numeric" autoComplete="off" autoFocus />
                </label>
                <label className="field field--boxed">
                  <span>Name on card</span>
                  <input value={card.name} onChange={setCardField('name')} placeholder="Asha Kumar" autoComplete="off" />
                </label>
                <div className="checkout__row">
                  <label className="field field--boxed">
                    <span>Expiry</span>
                    <input value={card.expiry} onChange={setCardField('expiry')} placeholder="MM/YY" inputMode="numeric" autoComplete="off" />
                  </label>
                  <label className="field field--boxed">
                    <span>CVV</span>
                    <input value={card.cvv} onChange={setCardField('cvv')} placeholder="123" inputMode="numeric" type="password" autoComplete="off" />
                  </label>
                </div>
              </div>
            )}

            <button className="btn btn--primary btn--wide" type="submit" disabled={!valid}>Pay {rupees(sale.salePrice)}</button>
            <p className="checkout__test">
              Test checkout: no real money moves. Any UPI ID like <b>asha@upi</b>, or card 4111 1111 1111 1111 with a future expiry.
            </p>
            <button type="button" className="btn btn--plain" onClick={() => submit('fail')}>Simulate a failed payment</button>
          </form>
        )}

        {phase === 'processing' && (
          <div className="checkout__state" role="status">
            <span className="spinner" aria-hidden="true" />
            <p className="checkout__title">Confirming your payment</p>
            <p>Please don&rsquo;t close this window.</p>
          </div>
        )}

        {phase === 'success' && (
          <div className="checkout__state" role="status">
            <svg className="tick" viewBox="0 0 52 52" aria-hidden="true"><circle cx="26" cy="26" r="24" /><path d="M14 27 l8 8 l16 -17" /></svg>
            <p className="checkout__title">Payment successful</p>
            <p>Placing your order…</p>
          </div>
        )}

        {(phase === 'failed' || expired) && (
          <div className="checkout__state" role="alert">
            <p className="checkout__title checkout__title--bad">{expired ? 'Time is up' : 'Payment did not go through'}</p>
            <p>{expired ? 'Your hold ran out and the phone went to the next person in line.' : problem}</p>
            <button className="btn btn--primary" onClick={onLeave}>Back to the shop</button>
          </div>
        )}

        {leaving && (
          <div className="checkout__leave" role="alertdialog" aria-labelledby="leave-title">
            <p className="checkout__title" id="leave-title">Leave this payment?</p>
            <p>Your phone stays in your cart for {formatDuration(left)}. Come back before then to finish paying.</p>
            <div className="checkout__leave-actions">
              <button className="btn btn--primary" onClick={() => setLeaving(false)} autoFocus>Keep paying</button>
              <button className="btn" onClick={onLeave}>Leave</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
