import { customerName, formatDuration } from '../format.js';

/**
 * The stock, drawn as a row of diyas: one lamp per phone.
 *   free -> lit flame, nobody holds it
 *   held -> rose flame, the holder's name and their time left
 *   paid -> teal lamp, sold for good
 */
function Diya({ state }) {
  return (
    <svg className={`diya diya--${state}`} viewBox="0 0 64 64" aria-hidden="true">
      <path className="diya__flame" d="M32 6 C38 16 40 22 40 27 A8 8 0 0 1 24 27 C24 22 26 16 32 6 Z" />
      <path className="diya__bowl" d="M6 38 H58 C56 50 46 58 32 58 C18 58 8 50 6 38 Z" />
      <path className="diya__rim" d="M6 38 H58" />
    </svg>
  );
}

export default function LampRow({ total, board, serverNow, holdMs }) {
  const lamps = [
    ...board.buyers.map((userId) => ({ state: 'paid', userId })),
    ...[...board.held]
      .sort((a, b) => a.expiresAt.localeCompare(b.expiresAt))
      .map((h) => ({ state: 'held', userId: h.userId, left: new Date(h.expiresAt) - serverNow })),
  ];
  while (lamps.length < total) lamps.push({ state: 'free' });

  const free = lamps.filter((l) => l.state === 'free').length;
  const summary = `${free} of ${total} phones free, ${board.held.length} in carts, ${board.buyers.length} paid`;

  return (
    <section className={`lamps${total > 30 ? ' lamps--compact' : ''}`} aria-label={summary}>
      <p className="lamps__summary">{summary}</p>
      <ol className="lamps__row">
        {lamps.slice(0, total).map((lamp, i) => (
          <li key={lamp.userId || `free-${i}`} className={`lamp lamp--${lamp.state}`}>
            <Diya state={lamp.state} />
            <span className="lamp__who">{lamp.userId ? customerName(lamp.userId) : 'Free'}</span>
            {lamp.state === 'held' && (
              <>
                <span className="lamp__time">{formatDuration(lamp.left)}</span>
                <span className="lamp__bar" style={{ '--left': Math.max(0, Math.min(1, lamp.left / holdMs)) }} />
              </>
            )}
            {lamp.state === 'paid' && <span className="lamp__time">Paid</span>}
          </li>
        ))}
      </ol>
    </section>
  );
}
