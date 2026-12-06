/** Service errors become JSON responses `{detail, errors?}` with their status (main.py's ServiceError handler). */
export class ServiceError extends Error {
  status = 400;
  details: Record<string, unknown>;
  headers?: Record<string, string>;
  constructor(message: string, opts: { details?: Record<string, unknown> } = {}) {
    super(message);
    this.details = opts.details ?? {};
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
/** An HTTP error with a status (FastAPI's HTTPException). */
export class HttpError extends ServiceError {
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
