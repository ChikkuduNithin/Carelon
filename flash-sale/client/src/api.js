/**
 * Thin wrapper over the backend API. Every call returns { ok, status, body }
 * and never throws for HTTP errors, so components can show the server's message.
 * Login is the backend's dev stub: the bearer token is the customer id.
 */
export const SALE_ID = 'diwali-2026-phone';

async function call(method, path, { user, body } = {}) {
  try {
    const res = await fetch(path, {
      method,
      headers: {
        ...(body && { 'Content-Type': 'application/json' }),
        ...(user && { Authorization: `Bearer ${user}` }),
      },
      body: body && JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, body: json };
  } catch {
    return { ok: false, status: 0, body: { error: { code: 'NETWORK', message: 'Cannot reach the server. Is it running on port 4000?' } } };
  }
}

export const api = {
  getSale: () => call('GET', `/api/sales/${SALE_ID}`),
  getBoard: () => call('GET', `/api/dev/sales/${SALE_ID}/board`),
  reserve: (user) => call('POST', `/api/sales/${SALE_ID}/reserve`, { user }),
  myStatus: (user) => call('GET', `/api/sales/${SALE_ID}/reservations/me`, { user }),
  cancel: (user, reservationId) => call('DELETE', `/api/reservations/${reservationId}`, { user }),
  pay: (user, reservationId, outcome) => call('POST', '/api/dev/pay', { user, body: { reservationId, outcome } }),
  resetSale: (opts) => call('POST', `/api/dev/sales/${SALE_ID}/reset`, { body: opts }),
};
