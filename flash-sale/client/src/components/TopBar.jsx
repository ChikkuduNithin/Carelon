const TABS = [
  { id: 'shop', href: '#/', label: 'Shop', hint: 'Be one shopper' },
  { id: 'rush', href: '#/rush', label: '20 customers', hint: 'The 12:00 rush' },
  { id: 'simulator', href: '#/simulator', label: 'Simulator', hint: 'Any crowd size' },
];

/**
 * Site header with the three ways to experience the sale. Pages are hash routes,
 * so the static build needs no server rewrite rules.
 */
export default function TopBar({ current }) {
  return (
    <header className="topbar">
      <a className="topbar__mark" href="#/">Diwali Mega Sale</a>
      <nav className="tabs" aria-label="Ways to try the sale">
        {TABS.map((t) => (
          <a key={t.id} href={t.href} className="tabs__tab" aria-current={current === t.id ? 'page' : undefined}>
            <span className="tabs__label">{t.label}</span>
            <span className="tabs__hint">{t.hint}</span>
          </a>
        ))}
      </nav>
    </header>
  );
}
