/**
 * Thin wrapper over the backend API. Every call returns { ok, status, body }
 * and never throws for HTTP errors, so components can show the server's message.
 * Login is the backend's dev stub: the bearer token is the customer id.
 */
export const SALE_ID = 'diwali-2026-phone';

async function call(method, path, { user, body, signal } = {}) {
  try {
    const res = await fetch(path, {
      method,
      headers: {
        ...(body && { 'Content-Type': 'application/json' }),
        ...(user && { Authorization: `Bearer ${user}` }),
      },
      body: body && JSON.stringify(body),
      signal,
    });
    const json = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, body: json };
  } catch {
    return { ok: false, status: 0, body: { error: { code: 'NETWORK', message: 'Cannot reach the server. Is it running on port 4000?' } } };
  }
}

export const api = {
  getSale: () => call('GET', `/api/sales/${SALE_ID}`),
  getBoard: (signal) => call('GET', `/api/dev/sales/${SALE_ID}/board`, { signal }),
  reserve: (user, signal) => call('POST', `/api/sales/${SALE_ID}/reserve`, { user, signal }),
  myStatus: (user, signal) => call('GET', `/api/sales/${SALE_ID}/reservations/me`, { user, signal }),
  cancel: (user, reservationId) => call('DELETE', `/api/reservations/${reservationId}`, { user }),
  pay: (user, reservationId, outcome, signal) => call('POST', '/api/dev/pay', { user, body: { reservationId, outcome }, signal }),
  payAll: (signal) => call('POST', `/api/dev/sales/${SALE_ID}/pay-all`, { signal }),
  resetSale: (opts) => call('POST', `/api/dev/sales/${SALE_ID}/reset`, { body: opts }),
};
