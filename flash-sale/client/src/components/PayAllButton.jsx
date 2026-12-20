import { useState } from 'react';
import { api } from '../api.js';

/**
 * One click pays every cart that is open right now (demo only: the server's
 * dev routes stand in for the payment gateway). Hidden when nobody holds a phone.
 */
export default function PayAllButton({ carts, onDone }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(null);
  if (carts === 0 && !note) return null;

  const payAll = async () => {
    setBusy(true);
    setNote(null);
    const r = await api.payAll();
    setNote(r.ok ? `Paid ${r.body.paid} of ${r.body.carts} carts.` : r.body.error?.message || 'Could not pay the carts.');
    setBusy(false);
    onDone?.();
  };

  return (
    <div className="payall">
      <button type="button" className="btn btn--primary" disabled={busy || carts === 0} onClick={payAll}>
        {busy ? 'Paying…' : `Pay all ${carts} ${carts === 1 ? 'cart' : 'carts'} at once`}
      </button>
      {note && <p className="payall__note" role="status">{note}</p>}
    </div>
  );
}
