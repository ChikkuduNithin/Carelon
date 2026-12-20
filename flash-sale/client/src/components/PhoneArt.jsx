/** The phone on sale, drawn in SVG: a rangoli arc behind it, the discount on its screen. */
export default function PhoneArt({ discountPct }) {
  return (
    <svg className="phoneart" viewBox="0 0 320 380" role="img" aria-label={`A phone with ${discountPct}% off on its screen`}>
      <g className="phoneart__rangoli" fill="none" strokeWidth="2">
        {[128, 108, 88].map((r, i) => (
          <circle key={r} cx="160" cy="210" r={r} strokeDasharray={i === 1 ? '2 10' : i === 0 ? '14 8' : '1 0'} />
        ))}
      </g>
      <g className="phoneart__petals">
        {Array.from({ length: 12 }, (_, i) => (
          <ellipse key={i} cx="160" cy="60" rx="7" ry="16" transform={`rotate(${i * 30} 160 210)`} />
        ))}
      </g>
      <rect className="phoneart__body" x="96" y="70" width="128" height="260" rx="22" />
      <rect className="phoneart__screen" x="105" y="86" width="110" height="228" rx="13" />
      <rect className="phoneart__notch" x="144" y="92" width="32" height="6" rx="3" />
      <text className="phoneart__big" x="160" y="180" textAnchor="middle">{discountPct}%</text>
      <text className="phoneart__small" x="160" y="206" textAnchor="middle">off today</text>
      <rect className="phoneart__bar" x="130" y="288" width="60" height="4" rx="2" />
    </svg>
  );
}
