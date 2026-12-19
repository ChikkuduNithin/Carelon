const { AppError } = require('../errors');
const { checkSignature } = require('../payments/signature');

/** Rejects payment callbacks that are unsigned, forged, or too old (replay protection). */
function requireGatewaySignature(secret) {
  return (req, res, next) => {
    const problem = req.rawBody
      ? checkSignature(secret, req.rawBody, req.get('X-Payment-Timestamp'), req.get('X-Payment-Signature'))
      : 'MISSING';
    if (problem === 'EXPIRED') {
      return next(new AppError(401, 'SIGNATURE_EXPIRED', 'X-Payment-Timestamp is more than 5 minutes from server time'));
    }
    if (problem) {
      return next(new AppError(401, 'INVALID_SIGNATURE', 'Missing or invalid X-Payment-Timestamp / X-Payment-Signature'));
    }
    return next();
  };
}

module.exports = { requireGatewaySignature };
