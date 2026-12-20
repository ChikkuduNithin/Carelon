import { useState } from 'react';
import { api } from './api.js';
import { useNow, usePolling } from './hooks.js';
import { formatDuration, rupees } from './format.js';
import LampRow from './components/LampRow.jsx';
import CartPanel from './components/CartPanel.jsx';
import RushPanel from './components/RushPanel.jsx';
import TopBar from './components/TopBar.jsx';

const HOLD_OPTIONS = [
  { label: '10 minutes', sec: 600 },
  { label: '1 minute', sec: 60 },
  { label: '20 seconds', sec: 20 },
];

export default function App() {
  const [sale, setSale] = useState(null);
  const [board, setBoard] = useState({ stock: 0, held: [], buyers: [], waitlist: [] });
  const [serverOffset, setServerOffset] = useState(0); // server clock - browser clock
  const [error, setError] = useState(null);
  const [startIn, setStartIn] = useState(10);
  const [holdSec, setHoldSec] = useState(600);
  const now = useNow(250);
  const serverNow = now + serverOffset;

  usePolling(async () => {
    const [s, b] = await Promise.all([api.getSale(), api.getBoard()]);
    if (s.ok) {
      setSale(s.body);
      setServerOffset(new Date(s.body.serverTime) - Date.now());
      setError(null);
    } else {
      setSale(null);
      setError(s.body.error);
    }
    if (b.ok) setBoard(b.body);
  }, 1000);

  const restart = async () => {
    const r = await api.resetSale({ startInSec: Number(startIn), holdTtlSec: Number(holdSec), totalStock: 10 });
    if (!r.ok) setError(r.body.error);
  };

  const opensIn = sale ? new Date(sale.startAt) - serverNow : 0;
  const status = !sale
    ? null
    : sale.status === 'UPCOMING' && opensIn > 0
      ? { text: `Opens in ${formatDuration(opensIn)}`, tone: 'upcoming' }
      : sale.status === 'SOLD_OUT'
        ? { text: 'Every phone is in a cart. Join the line.', tone: 'soldout' }
        : sale.status === 'ENDED'
          ? { text: 'The sale has ended', tone: 'ended' }
          : { text: 'Live now', tone: 'live' };

  return (
    <div className="page">
      <TopBar current="sale" />
      <header className="masthead">
        <h1>Diwali Mega Sale</h1>
        {sale && (
          <div className="offer">
            <p className="offer__product">{sale.product.name}</p>
            <p className="offer__price">
              <del>{rupees(sale.originalPrice)}</del> <strong>{rupees(sale.salePrice)}</strong>
              <span className="offer__off">{sale.discountPct}% off</span>
            </p>
            <p className={`status status--${status.tone}`} role="status">{status.text}</p>
          </div>
        )}
      </header>

      {error && !sale && (
        <div className="notice" role="alert">
          <p>{error.code === 'SALE_NOT_FOUND' ? 'No sale is scheduled yet. Start one below.' : error.message}</p>
        </div>
      )}

      {sale && (
        <>
          <LampRow total={sale.totalStock} board={board} serverNow={serverNow} holdMs={sale.holdTtlSec * 1000} />
          <main className="columns">
            <CartPanel sale={sale} serverNow={serverNow} />
            <RushPanel sale={sale} serverOffset={serverOffset} board={board} />
          </main>
        </>
      )}

      <footer className="restart">
        <h2>Restart the sale</h2>
        <p>Clears every cart, order and the line, then opens 10 new phones.</p>
        <div className="restart__form">
          <label className="field">
            <span>Opens in (seconds)</span>
            <input type="number" min="0" max="3600" value={startIn} onChange={(e) => setStartIn(e.target.value)} />
          </label>
          <label className="field">
            <span>Cart hold</span>
            <select value={holdSec} onChange={(e) => setHoldSec(e.target.value)}>
              {HOLD_OPTIONS.map((o) => (
                <option key={o.sec} value={o.sec}>{o.label}</option>
              ))}
            </select>
          </label>
          <button className="btn" onClick={restart}>Restart sale</button>
        </div>
      </footer>
    </div>
  );
}
