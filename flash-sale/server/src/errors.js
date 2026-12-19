/**
 * An error we throw on purpose. It carries the HTTP status and a stable
 * machine-readable code, e.g. new AppError(409, 'SOLD_OUT', 'No units left').
 * Every error response has the same shape: { error: { code, message } }.
 */
class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

module.exports = { AppError };
