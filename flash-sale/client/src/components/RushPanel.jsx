import { useState } from 'react';
import { api } from '../api.js';
import { customerName } from '../format.js';

const CUSTOMERS = Array.from({ length: 20 }, (_, i) => `u${i + 1}`);

const RESULT_TEXT = {
  201: 'Got a phone',
  200: 'Already had one',
  202: 'In line',
};

/**
 * The use case itself: 20 customers press "Add to cart" at the same instant.
 * If the sale has not opened yet, the clicks are sent the moment it opens
 * (timed by the SERVER's clock).
 */
export default function RushPanel({ sale, serverOffset, waitlist }) {
  const [results, setResults] = useState(null);
  const [phase, setPhase] = useState('idle'); // idle | armed | sending

  const rush = async () => {
    setResults(null);
    const waitMs = new Date(sale.startAt) - (Date.now() + serverOffset);
    if (waitMs > 0) {
      setPhase('armed');
      await new Promise((r) => setTimeout(r, waitMs + 30));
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

      {results && (
        <>
          <p className="rush__tally" aria-live="polite">
            When the clicks landed: {won} got a phone, {lined} joined the line
            {results.length - won - lined > 0 && `, ${results.length - won - lined} were turned away`}.
          </p>
          <ul className="rush__grid">
            {results.map((r) => (
              <li key={r.user} className={`tile tile--${r.status === 201 || r.status === 200 ? 'won' : r.status === 202 ? 'line' : 'no'}`}>
                <span className="tile__who">{customerName(r.user)}</span>
                <span className="tile__what">
                  {r.status === 202 ? `In line, number ${r.body.position}` : RESULT_TEXT[r.status] || r.body.error?.message}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}

      <h3 className="rush__subhead">Waiting in line</h3>
      {waitlist.length === 0 ? (
        <p className="rush__empty">Nobody is waiting.</p>
      ) : (
        <ol className="queue">
          {waitlist.map((u) => (
            <li key={u}>{customerName(u)}</li>
          ))}
        </ol>
      )}
    </section>
  );
}
