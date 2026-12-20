import { useState } from 'react';
import { useSale } from './hooks.js';
import { formatDuration, rupees } from './format.js';
import LampRow from './components/LampRow.jsx';
import CartPanel from './components/CartPanel.jsx';
import RushPanel from './components/RushPanel.jsx';
import TopBar from './components/TopBar.jsx';
import RestartPanel from './components/RestartPanel.jsx';

export default function App() {
  const { sale, board, error, setError, serverOffset, serverNow } = useSale({ withBoard: true });
  const [user, setUser] = useState('u1'); // whose cart the left panel shows

  // Clicking a customer in the rush results opens their cart, and brings it into view on small screens.
  const openCustomer = (u) => {
    setUser(u);
    const heading = document.getElementById('cart-title');
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    heading?.scrollIntoView({ block: 'nearest', behavior: calm ? 'auto' : 'smooth' });
    heading?.focus({ preventScroll: true });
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
      <TopBar current="rush" />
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
            <CartPanel sale={sale} serverNow={serverNow} user={user} onUserChange={setUser} />
            <RushPanel sale={sale} serverOffset={serverOffset} board={board} selected={user} onSelect={openCustomer} />
          </main>
        </>
      )}

      <RestartPanel onError={setError} />
    </div>
  );
}
