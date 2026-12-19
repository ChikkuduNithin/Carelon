const { AppError } = require('../errors');
const { isValidSignature } = require('../payments/signature');

/** Rejects payment callbacks that are not signed with our shared secret. */
function requireGatewaySignature(secret) {
  return (req, res, next) => {
    if (!req.rawBody || !isValidSignature(secret, req.rawBody, req.get('X-Payment-Signature'))) {
      return next(new AppError(401, 'INVALID_SIGNATURE', 'Missing or invalid X-Payment-Signature'));
    }
    return next();
  };
}

module.exports = { requireGatewaySignature };
