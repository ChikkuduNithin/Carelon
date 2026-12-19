const { AppError } = require('../errors');

/**
 * Validates req.body with a zod schema. On success the cleaned, typed data
 * (with defaults applied) is put on req.validBody. On failure: 400 with the
 * list of problems.
 */
function validateBody(schema) {
  return (req, res, next) => {
    const result = schema.safeParse(req.body ?? {});
    if (!result.success) {
      const details = result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
      return next(new AppError(400, 'VALIDATION_ERROR', 'Invalid request body', details));
    }
    req.validBody = result.data;
    return next();
  };
}

module.exports = { validateBody };
