const { AppError } = require('../errors');

function notFound(req, res) {
  res.status(404).json({ error: { code: 'NOT_FOUND', message: `No route for ${req.method} ${req.path}` } });
}

// Express recognises an error handler by its 4 arguments.
// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  if (err instanceof AppError) {
    return res.status(err.status).json({
      error: { code: err.code, message: err.message, ...(err.details && { details: err.details }) },
    });
  }
  // MongoDB unreachable -> 503, so clients know to retry (not a 500 "bug").
  if (/^Mongo(ServerSelection|Network|NetworkTimeout)Error$/.test(err.name)) {
    return res.status(503).json({ error: { code: 'DB_UNAVAILABLE', message: 'Database temporarily unavailable. Please retry.' } });
  }
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: { code: 'INVALID_JSON', message: 'Request body is not valid JSON' } });
  }
  console.error('[unhandled]', err);
  return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Something went wrong' } });
}

module.exports = { notFound, errorHandler };
