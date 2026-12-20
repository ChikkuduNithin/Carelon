import { useEffect, useRef, useState, useMemo, memo } from 'react';
import { api } from './api.js';
import { usePolling } from './hooks.js';
import { customerName, rupees } from './format.js';
import { waitForOpen } from './rushTimer.js';
import { LIMITS, clampInt, customerIds, customerState, decideOutcome, everyonePays, newlyHeld, splitWinners, tallyClicks } from './simulation.js';
import TopBar from './components/TopBar.jsx';
import PayAllButton from './components/PayAllButton.jsx';

const PHONE_PRESETS = [10, 50, 100, 500];
const CUSTOMER_PRESETS = [20, 100, 500, 1000];
const HOLDS = [
  { label: '10 minutes', sec: 600 },
  { label: '1 minute', sec: 60 },
  { label: '20 seconds', sec: 20 },
  { label: '10 seconds', sec: 10 },
];
const EMPTY_BOARD = { stock: 0, held: [], buyers: [], waitlist: [] };

/** A typed number with quick presets. The value is kept in range when you leave the field. */
function Knob({ id, label, unit, limits, value, onChange, presets, disabled }) {
  return (
    <div className="knob">
      <label htmlFor={id}>{label}</label>
      <div className="knob__value">
        <input
          id={id}
          type="number"
          inputMode="numeric"
          min={limits.min}
          max={limits.max}
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          onBlur={() => onChange(String(clampInt(value, limits)))}
        />
        <span className="knob__unit">{unit}</span>
      </div>
      {presets && (
        <div className="chips" role="group" aria-label={`${label} presets`}>
          {presets.map((p) => (
            <button key={p} type="button" className="chip" aria-pressed={Number(value) === p} disabled={disabled} onClick={() => onChange(String(p))}>
              {p}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const BEAD_TITLE = { paid: 'paid', won: 'phone in cart', line: 'in line', out: 'no phone' };
/** The grid of customers. Memoised: it only redraws when a customer's state actually changes. */
const Beads = memo(function Beads({ states }) {
  return (
    <ul className="beads" aria-label={`Each square is one of ${states.length} customers`}>
      {states.map(([u, s]) => (
        <li key={u} className={`bead bead--${s}`} title={`${customerName(u)}: ${BEAD_TITLE[s]}`} />
      ))}
    </ul>
  );
});

/**
 * Run the rush at any size. You choose how many phones and customers, what the
 * winners do next, and the page restarts the sale, fires every click at the
 * same moment and shows what the system did with them.
 */
export default function Simulator() {
  const [phones, setPhones] = useState('10');
  const [customers, setCustomers] = useState('20');
  const [startIn, setStartIn] = useState('3');
  const [holdSec, setHoldSec] = useState(60);
  const [payPct, setPayPct] = useState(70);
  const [failPct, setFailPct] = useState(30);
  const [payAllBelow, setPayAllBelow] = useState('0');
  const [round, setRound] = useState(1);
  const [promoted, setPromoted] = useState(0);

  const [phase, setPhase] = useState('idle'); // idle | resetting | waiting | sending | paying | cascading
  const [run, setRun] = useState(null); // { phones, customers, clicks, split, finishedAt }
  const [sale, setSale] = useState(null);
  const [board, setBoard] = useState(EMPTY_BOARD);
  const [error, setError] = useState(null);
  const ctrl = useRef(null);

  useEffect(() => () => ctrl.current?.abort(), []);

  // Re-render only when something changed: with 1,000 customers a board is large and
  // redrawing it every second for an identical answer is what made the page lag.
  const lastSeen = useRef({ sale: '', board: '' });
  usePolling(async () => {
    const [s, b] = await Promise.all([api.getSale(), api.getBoard()]);
    if (s.ok) {
      const key = JSON.stringify({ ...s.body, serverTime: 0 });
      if (key !== lastSeen.current.sale) { lastSeen.current.sale = key; setSale(s.body); }
    }
    if (b.ok) {
      const key = JSON.stringify(b.body);
      if (key !== lastSeen.current.board) { lastSeen.current.board = key; setBoard(b.body); }
    }
  }, 1000);

  const busy = phase !== 'idle';

  const start = async () => {
    const nPhones = clampInt(phones, LIMITS.phones);
    const nCustomers = clampInt(customers, LIMITS.customers);
    const nStart = clampInt(startIn, LIMITS.startIn);
    setPhones(String(nPhones));
    setCustomers(String(nCustomers));
    setStartIn(String(nStart));
    setError(null);
    setRun(null);
    setRound(1);
    setPromoted(0);
    const below = clampInt(payAllBelow, { min: 0, max: LIMITS.customers.max });
    setPayAllBelow(String(below));
    const mine = new AbortController();
    ctrl.current = mine;

    setPhase('resetting');
    const reset = await api.resetSale({ startInSec: nStart, holdTtlSec: holdSec, totalStock: nPhones });
    if (!reset.ok) return fail(reset.body.error?.message || 'Could not restart the sale.');
    const fresh = await api.getSale();
    if (!fresh.ok) return fail(fresh.body.error?.message || 'Could not read the new sale.');
    setSale(fresh.body);

    setPhase('waiting');
    const offset = new Date(fresh.body.serverTime) - Date.now();
    const waitMs = new Date(fresh.body.startAt) - (Date.now() + offset);
    if (waitMs > 0 && !(await waitForOpen(waitMs + 30, mine.signal))) return setPhase('idle');

    setPhase('sending');
    const clicks = await Promise.all(customerIds(nCustomers).map(async (user) => ({ user, ...(await api.reserve(user, mine.signal)) })));
    if (mine.signal.aborted) return setPhase('idle');
    const winners = clicks.filter((c) => c.status === 201);
    const split = splitWinners(winners.map((w) => w.user), payPct, failPct);
    setRun({ phones: nPhones, customers: nCustomers, clicks, split });

    setPhase('paying');
    const byUser = new Map(winners.map((w) => [w.user, w.body.reservationId]));
    await Promise.all([
      ...split.pay.map((u) => api.pay(u, byUser.get(u), 'success', mine.signal)),
      ...split.fail.map((u) => api.pay(u, byUser.get(u), 'fail', mine.signal)),
    ]);

    if (mine.signal.aborted) return setPhase('idle');

    // Phones that come back (failed payment, expired hold) move to the next people in line.
    // Those people shop like everyone else, until the carts are empty or the simulation is stopped.
    setPhase('cascading');
    const handled = new Set(winners.map((w) => w.user));
    let rounds = 1;
    let quiet = 0;
    while (!mine.signal.aborted) {
      if (!(await waitForOpen(600, mine.signal))) break;
      const b = await api.getBoard(mine.signal);
      if (!b.ok) break;
      const fresh = newlyHeld(b.body, handled);
      if (fresh.length) {
        quiet = 0;
        rounds += 1;
        setRound(rounds);
        setPromoted((n) => n + fresh.length);
        const everyone = everyonePays(b.body.waitlist.length, below);
        await Promise.all(
          fresh.map(async (u) => {
            handled.add(u);
            const outcome = everyone ? 'pay' : decideOutcome(Math.random(), payPct, failPct);
            if (outcome === 'walk') return;
            const mineNow = await api.myStatus(u, mine.signal);
            if (mineNow.ok && mineNow.body.reservationId) {
              await api.pay(u, mineNow.body.reservationId, outcome === 'pay' ? 'success' : 'fail', mine.signal);
            }
          })
        );
      } else if (b.body.held.length === 0) {
        quiet += 1;
        if (quiet >= 3) break; // nobody holds a phone any more: the sale has settled
      } else {
        quiet = 0; // someone is still holding a cart that will pay, fail or expire
      }
    }
    setPhase('idle');
  };

  function fail(message) {
    setError(message);
    setPhase('idle');
  }

  // Cancels every request still in flight and returns the page to idle at once.
  const stop = () => {
    ctrl.current?.abort();
    setPhase('idle');
  };
  const setPay = (v) => {
    setPayPct(v);
    setFailPct((f) => Math.min(f, 100 - v));
  };
  const setFailure = (v) => setFailPct(Math.min(v, 100 - payPct));

  const tally = run ? tallyClicks(run.clicks) : null;
  const total = run?.phones ?? sale?.totalStock ?? 0;
  const sold = board.buyers.length;
  const inCarts = board.held.length;
  const consistent = sold + inCarts <= total;
  // Every phone is paid for and no cart is open: nobody in the line can ever get one now.
  const settled = Boolean(run) && board.stock <= 0 && board.held.length === 0 && board.waitlist.length > 0;
  const lineLeft = settled ? 0 : board.waitlist.length;
  const missedOut = (tally?.turnedAway ?? 0) + (settled ? board.waitlist.length : 0);
  const beadStates = useMemo(() => {
    if (!run) return [];
    const paid = new Set(board.buyers);
    const held = new Set(board.held.map((h) => h.userId));
    const line = new Set(board.waitlist);
    return customerIds(run.customers).map((u) => [u, paid.has(u) ? 'paid' : held.has(u) ? 'won' : line.has(u) && !settled ? 'line' : 'out']);
  }, [run, board, settled]);
  const phaseText = {
    resetting: 'Restarting the sale…',
    waiting: 'Clicks are armed and go out the moment the sale opens.',
    sending: `Sending ${run?.customers ?? clampInt(customers, LIMITS.customers)} clicks…`,
    paying: 'Winners are paying…',
    cascading: `Round ${round}: ${promoted} people promoted from the line so far. Waiting on carts that are still open.`,
  }[phase];

  return (
    <div className="page">
      <TopBar current="simulator" />
      <div className="sim__head">
        <h1>Simulator</h1>
        <p>
          Pick how many phones are on sale and how many customers press &ldquo;Add to cart&rdquo; at the same moment. The sale restarts and the clicks go out together.
        </p>
      </div>

      <div className="sim">
        <form className="sim__controls" onSubmit={(e) => { e.preventDefault(); if (!busy) start(); }}>
          <Knob id="phones" label="Phones on sale" unit={`of up to ${LIMITS.phones.max}`} limits={LIMITS.phones} value={phones} onChange={setPhones} presets={PHONE_PRESETS} disabled={busy} />
          <Knob id="customers" label="Customers clicking" unit={`of up to ${LIMITS.customers.max}`} limits={LIMITS.customers} value={customers} onChange={setCustomers} presets={CUSTOMER_PRESETS} disabled={busy} />

          <div className="split">
            <span className="field"><span>What the winners do</span></span>
            <div className="split__bar" aria-hidden="true">
              <i className="pay" style={{ width: `${payPct}%` }} />
              <i className="fail" style={{ width: `${failPct}%` }} />
            </div>
            <div className="split__rows">
              <label className="split__row">
                <span>Pay</span>
                <output>{payPct}%</output>
                <input type="range" min="0" max="100" value={payPct} disabled={busy} onChange={(e) => setPay(Number(e.target.value))} />
              </label>
              <label className="split__row">
                <span>Payment fails</span>
                <output>{failPct}%</output>
                <input type="range" min="0" max={100 - payPct} value={failPct} disabled={busy} onChange={(e) => setFailure(Number(e.target.value))} />
              </label>
              <p className="sim__hint">The other {100 - payPct - failPct}% leave the phone in the cart until the hold runs out. Anyone who gets a phone from the line behaves the same way.</p>
            </div>
          </div>

          <div className="sim__row2" style={{ display: 'flex', gap: 24, flexWrap: 'wrap' }}>
            <label className="field">
              <span>Cart hold</span>
              <select value={holdSec} disabled={busy} onChange={(e) => setHoldSec(Number(e.target.value))}>
                {HOLDS.map((h) => <option key={h.sec} value={h.sec}>{h.label}</option>)}
              </select>
            </label>
            <label className="field">
              <span>Opens in (seconds)</span>
              <input type="number" min="0" max={LIMITS.startIn.max} value={startIn} disabled={busy} style={{ minWidth: 120 }} onChange={(e) => setStartIn(e.target.value)} />
            </label>
          </div>

          <label className="field">
            <span>Everyone pays once fewer than this many are in line (0 is off)</span>
            <input type="number" min="0" max={LIMITS.customers.max} value={payAllBelow} disabled={busy} style={{ minWidth: 120 }} onChange={(e) => setPayAllBelow(e.target.value)} />
          </label>

          <div className="sim__actions">
            <button className="btn btn--primary" type="submit" disabled={busy}>Run the rush</button>
            {(phase === 'waiting' || phase === 'cascading') && <button className="btn btn--plain" type="button" onClick={stop}>{phase === 'waiting' ? 'Cancel' : 'Stop here'}</button>}
          </div>
          {error && <p className="sim__error" role="alert">{error}</p>}
        </form>

        <section className="sim__results" aria-label="Results">
          {!run && !busy && (
            <p className="sim__empty">
              Nothing has run yet. Choose your numbers and run the rush. You will see who got a phone, who joined the line and who was turned away, then watch the line move as holds expire.
            </p>
          )}
          {phaseText && <p className="phase" role="status">{phaseText}</p>}
          <PayAllButton carts={board.held.length} />

          {run && (
            <>
              <div className="figures">
                <div className="figure figure--paid"><strong>{sold}</strong><span>paid</span></div>
                <div className="figure figure--held"><strong>{inCarts}</strong><span>in a cart</span></div>
                <div className="figure"><strong>{Math.max(0, board.stock)}</strong><span>still free</span></div>
                <div className="figure figure--line"><strong>{lineLeft}</strong><span>in line</span></div>
                <div className="figure"><strong>{missedOut}</strong><span>{settled ? 'missed out' : 'turned away'}</span></div>
              </div>

              <p className={`verdict${consistent ? '' : ' verdict--bad'}`} aria-live="polite">
                {consistent ? (
                  <>
                    <strong>{run.customers} customers</strong> went for <strong>{run.phones} {run.phones === 1 ? 'phone' : 'phones'}</strong>. {tally.won} got one at the click and {tally.lined} joined the line.
                    {' '}Paid orders plus carts never went past the stock{sale && sold ? `, ${sold} sold at ${rupees(sale.salePrice)}` : ''}.
                    {settled && ` All ${total} phones are sold, so the ${board.waitlist.length} still in line missed out.`}
                    {promoted > 0 && ` ${promoted} more got a phone from the line as carts failed or expired, over ${round - 1} ${round - 1 === 1 ? 'round' : 'rounds'}.`}
                  </>
                ) : (
                  <><strong>Oversold.</strong> {sold} paid and {inCarts} in carts, but only {total} phones exist.</>
                )}
              </p>

              <Beads states={beadStates} />
              <div className="key" aria-hidden="true">
                <span><i style={{ background: 'var(--ok)' }} />Paid</span>
                <span><i style={{ background: 'var(--hot)' }} />Phone in cart</span>
                <span><i style={{ background: 'var(--accent)' }} />In line</span>
                <span><i style={{ boxShadow: 'inset 0 0 0 1px var(--muted)' }} />No phone</span>
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
