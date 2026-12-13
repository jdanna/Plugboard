/** Service errors become JSON responses `{detail, errors?}` with their status (main.py's ServiceError handler). */
export class ServiceError extends Error {
  status = 400;
  details: Record<string, unknown>;
  headers?: Record<string, string>;
  /** A short word that a client can test (the answer's `code`: `{detail, code}`), for a refusal that it handles on
   *  its own. */
  answerCode?: string;
  constructor(message: string, opts: { details?: Record<string, unknown>; code?: string } = {}) {
    super(message);
    this.details = opts.details ?? {};
    if (opts.code) this.answerCode = opts.code;
  }
}
export class NotFound extends ServiceError {
  status = 404;
}
export class Forbidden extends ServiceError {
  status = 403;
}
export class Invalid extends ServiceError {
  status = 422;
}
export class Conflict extends ServiceError {
  status = 409;
}
export class Unauthorized extends ServiceError {
  status = 401;
}
export class RateLimited extends ServiceError {
  status = 429;
  constructor(message: string, retryAfter: number) {
    super(message);
    this.headers = { "Retry-After": String(Math.max(1, Math.ceil(retryAfter))) };
  }
}
/** A write the database could not store (413): an item's values past `MAX_ITEM_BYTES`. */
export class TooLarge extends ServiceError {
  status = 413;
}
/** An HTTP error with a status (FastAPI's HTTPException). */
export class HttpError extends ServiceError {
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
