import { rupees } from '../format.js';

/** The last screen of the journey: what was bought, and what to do next. */
export default function OrderPlaced({ sale, order, onNewShopper }) {
  return (
    <section className="placed" aria-labelledby="placed-title">
      <svg className="tick tick--big" viewBox="0 0 52 52" aria-hidden="true"><circle cx="26" cy="26" r="24" /><path d="M14 27 l8 8 l16 -17" /></svg>
      <h1 id="placed-title">Order placed</h1>
      <p className="placed__lede">The phone is yours. Happy Diwali.</p>

      <dl className="placed__facts">
        <div><dt>Item</dt><dd>{sale.product.name}</dd></div>
        <div><dt>Paid</dt><dd>{rupees(sale.salePrice)} <del>{rupees(sale.originalPrice)}</del></dd></div>
        <div><dt>Order ID</dt><dd className="placed__id">{order.orderId}</dd></div>
        {order.placedAt && <div><dt>Placed</dt><dd>{new Date(order.placedAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}</dd></div>}
      </dl>

      <p className="placed__note">Each customer can buy one phone, so this shopper&rsquo;s cart is closed.</p>
      <div className="placed__actions">
        <button className="btn btn--primary" onClick={onNewShopper}>Shop as someone new</button>
        <a className="btn" href="#/rush">Watch 20 customers rush</a>
      </div>
    </section>
  );
}
