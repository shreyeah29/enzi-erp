/** A business-rule or request error with a stable machine code (spec §7.5, RFC 7807). */
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
    readonly fieldErrors?: { field: string; message: string }[],
  ) {
    super(message);
  }

  static badRequest(code: string, message: string, details?: Record<string, unknown>) {
    return new AppError(400, code, message, details);
  }
  static unauthorized(message = 'Authentication required', code = 'UNAUTHENTICATED') {
    return new AppError(401, code, message);
  }
  static forbidden(code: string, message: string, details?: Record<string, unknown>) {
    return new AppError(403, code, message, details);
  }
  static notFound(what: string, id?: string) {
    return new AppError(404, 'NOT_FOUND', `${what} not found`, id ? { id } : undefined);
  }
  static conflict(code: string, message: string, details?: Record<string, unknown>) {
    return new AppError(409, code, message, details);
  }
  /** Business rule violated (422). */
  static rule(code: string, message: string, details?: Record<string, unknown>) {
    return new AppError(422, code, message, details);
  }
}
