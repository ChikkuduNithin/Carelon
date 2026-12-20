import { useState } from 'react';
import { api } from '../api.js';

const HOLD_OPTIONS = [
  { label: '10 minutes', sec: 600 },
  { label: '1 minute', sec: 60 },
  { label: '20 seconds', sec: 20 },
];

/** Starts the demo sale over: clears every cart, order and the line, then opens new phones. */
export default function RestartPanel({ onError, onRestarted }) {
  const [startIn, setStartIn] = useState(10);
  const [holdSec, setHoldSec] = useState(600);

  const restart = async () => {
    const r = await api.resetSale({ startInSec: Number(startIn), holdTtlSec: Number(holdSec), totalStock: 10 });
    if (!r.ok) onError?.(r.body.error);
    else onRestarted?.();
  };

  return (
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
  );
}
