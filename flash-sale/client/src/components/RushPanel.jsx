import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { customerName } from '../format.js';
import { waitForOpen } from '../rushTimer.js';
import PayAllButton from './PayAllButton.jsx';

const QUEUE_SHOWN = 20;
const CUSTOMERS = Array.from({ length: 20 }, (_, i) => `u${i + 1}`);

/**
 * Where a customer stands RIGHT NOW, from the live board (refreshed every few
 * seconds), so the tiles always agree with the "Waiting in line" list.
 */
function liveStatus(user, board) {
  if (board.buyers.includes(user)) return { tone: 'paid', text: 'Paid' };
  if (board.held.some((h) => h.userId === user)) return { tone: 'won', text: 'Has a phone in cart' };
  const place = board.waitlist.indexOf(user);
  if (place >= 0) return { tone: 'line', text: `In line, number ${place + 1}` };
  return { tone: 'no', text: 'No phone now' };
}

/** What happened to this customer's click during the rush (never changes). */
function rushText(r) {
  if (r.status === 202) return `line #${r.body.position}`;
  if (r.status === 201 || r.status === 200) return 'got a phone';
  return r.body.error?.message || 'turned away';
}

/**
 * The use case itself: 20 customers press "Add to cart" at the same instant.
 * If the sale has not opened yet, the clicks are sent the moment it opens
 * (timed by the SERVER's clock). Each tile then follows that customer live.
 */
export default function RushPanel({ sale, serverOffset, board, selected, onSelect }) {
  const { waitlist } = board;
  const [results, setResults] = useState(null);
  const [phase, setPhase] = useState('idle'); // idle | armed | sending
  const armed = useRef(null); // AbortController of the pending (armed) rush

  // "Restart sale" gives the sale a new startAt, and unmounting ends the panel:
  // either way an armed rush belongs to the OLD sale. Cancel it so its clicks
  // are never sent to the new one.
  useEffect(() => () => armed.current?.abort(), [sale.startAt]);

  const rush = async () => {
    setResults(null);
    const waitMs = new Date(sale.startAt) - (Date.now() + serverOffset);
    if (waitMs > 0) {
      const ctrl = new AbortController();
      armed.current = ctrl;
      setPhase('armed');
      const opened = await waitForOpen(waitMs + 30, ctrl.signal);
      if (armed.current === ctrl) armed.current = null;
      if (!opened) {
        setPhase('idle');
        return;
      }
    }
    setPhase('sending');
    const all = await Promise.all(CUSTOMERS.map(async (u) => ({ user: u, ...(await api.reserve(u)) })));
    setResults(all);
    setPhase('idle');
  };

  const won = results?.filter((r) => r.status === 201).length ?? 0;
  const lined = results?.filter((r) => r.status === 202).length ?? 0;

  return (
    <section className="panel rush" aria-labelledby="rush-title">
      <h2 id="rush-title">The 12:00 rush</h2>
      <p className="rush__lede">
        Send 20 customers&rsquo; &ldquo;Add to cart&rdquo; clicks at the same instant. Only {sale.totalStock} can get a phone.
      </p>
      <button className="btn btn--primary" onClick={rush} disabled={phase !== 'idle' || sale.status === 'ENDED'}>
        {phase === 'armed' ? 'Waiting for the sale to open…' : phase === 'sending' ? 'Sending 20 clicks…' : sale.status === 'UPCOMING' ? 'Send 20 clicks when the sale opens' : 'Send 20 clicks now'}
      </button>

      <PayAllButton carts={board.held.length} />

      {results && (
        <>
          <p className="rush__tally" aria-live="polite">
            When the clicks landed: {won} got a phone, {lined} joined the line
            {results.length - won - lined > 0 && `, ${results.length - won - lined} were turned away`}.
          </p>
          <p className="rush__hint">Select a customer to open their cart: add to cart, pay or fail the payment.</p>
          <ul className="rush__grid">
            {results.map((r) => {
              const now = liveStatus(r.user, board);
              return (
                <li key={r.user}>
                  <button
                    type="button"
                    className={`tile tile--${now.tone}`}
                    aria-pressed={selected === r.user}
                    aria-label={`Open ${customerName(r.user)}'s cart. ${now.text}.`}
                    onClick={() => onSelect(r.user)}
                  >
                    <span className="tile__who">{customerName(r.user)}</span>
                    <span className="tile__what">{now.text}</span>
                    <span className="tile__was">At the rush: {rushText(r)}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </>
      )}

      <h3 className="rush__subhead">Waiting in line</h3>
      {waitlist.length === 0 ? (
        <p className="rush__empty">Nobody is waiting.</p>
      ) : (
        <ol className="queue">
          {waitlist.slice(0, QUEUE_SHOWN).map((u) => (
            <li key={u}>
              <button type="button" className="queue__who" aria-pressed={selected === u} onClick={() => onSelect(u)}>{customerName(u)}</button>
            </li>
          ))}
        </ol>
      )}
      {waitlist.length > QUEUE_SHOWN && (
        <p className="rush__empty">and {waitlist.length - QUEUE_SHOWN} more in line.</p>
      )}
    </section>
  );
}
