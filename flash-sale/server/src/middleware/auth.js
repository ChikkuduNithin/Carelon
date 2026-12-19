const crypto = require('crypto');
const { AppError } = require('../errors');

/** Constant-time string comparison, so response timing never leaks how much of a key was right. */
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** Admin endpoints: require the X-Admin-Key header. */
function requireAdmin(adminKey) {
  return (req, res, next) => {
    const key = req.get('X-Admin-Key');
    if (!key || !safeEqual(key, adminKey)) {
      return next(new AppError(401, 'UNAUTHORIZED', 'Missing or invalid X-Admin-Key'));
    }
    return next();
  };
}

/**
 * Customer endpoints: DEV STUB for login. The bearer token IS the userId,
 * e.g. "Authorization: Bearer u1". In production this middleware would verify
 * a signed JWT and read the userId from it; nothing else in the app changes.
 */
function requireCustomer(req, res, next) {
  const match = /^Bearer ([A-Za-z0-9_-]{1,64})$/.exec(req.get('Authorization') || '');
  if (!match) {
    return next(new AppError(401, 'UNAUTHORIZED', 'Send "Authorization: Bearer <userId>"'));
  }
  req.userId = match[1];
  return next();
}

module.exports = { requireAdmin, requireCustomer, safeEqual };
