/**
 * Live demo of the use case against a RUNNING server:
 * 20 customers press "Add to Cart" at the same instant the sale opens.
 *
 *   npm run seed -- --reset --start-in 5
 *   npm start                     (another terminal)
 *   node scripts/demo-20.js
 */
const BASE = process.env.BASE_URL || 'http://localhost:4000';
const SALE = process.argv[2] || 'diwali-2026-phone';
const CUSTOMERS = Number(process.argv[3] || 20);

async function main() {
  const sale = await (await fetch(`${BASE}/api/sales/${SALE}`)).json();
  const waitMs = new Date(sale.startAt) - new Date(sale.serverTime);
  console.log(`Sale ${sale.status}: ${sale.availableStock} phones at ₹${sale.salePrice / 100}.`);
  if (waitMs > 0) {
    console.log(`Waiting ${(waitMs / 1000).toFixed(1)} s for 12:00 (server clock)...`);
    await new Promise((r) => setTimeout(r, waitMs + 50));
  }

  // Fire all requests at once.
  const users = Array.from({ length: CUSTOMERS }, (_, i) => `u${i + 1}`);
  const results = await Promise.all(
    users.map(async (u) => {
      const res = await fetch(`${BASE}/api/sales/${SALE}/reserve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${u}` },
      });
      return { user: u, http: res.status, ...(await res.json()) };
    })
  );

  console.table(
    results.map((r) => ({
      customer: r.user,
      http: r.http,
      result: r.status || r.error?.code,
      detail: r.position ? `waitlist #${r.position}` : r.expiresAt ? `hold until ${r.expiresAt}` : '',
    }))
  );
  const after = await (await fetch(`${BASE}/api/sales/${SALE}`)).json();
  console.log(
    `RESERVED: ${results.filter((r) => r.http === 201).length}   WAITLISTED: ${results.filter((r) => r.http === 202).length}   ` +
      `stock left: ${after.availableStock}   waitlist length: ${after.waitlistLength}   status: ${after.status}`
  );
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
