/** Site header with the two pages. Pages are hash routes, so the static build needs no server rewrite rules. */
export default function TopBar({ current }) {
  return (
    <header className="topbar">
      <a className="topbar__mark" href="#/">Diwali Mega Sale</a>
      <nav className="topbar__nav" aria-label="Pages">
        <a href="#/" aria-current={current === 'sale' ? 'page' : undefined}>The sale</a>
        <a href="#/simulator" aria-current={current === 'simulator' ? 'page' : undefined}>Simulator</a>
      </nav>
    </header>
  );
}
