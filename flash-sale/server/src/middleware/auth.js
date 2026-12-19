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

module.exports = { requireAdmin, safeEqual };
