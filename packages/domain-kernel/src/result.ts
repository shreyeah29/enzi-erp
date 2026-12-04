/** Business-rule outcome without throwing. `code` is a stable machine code (spec §7.5), e.g. INV_NEGATIVE_STOCK. */
export type Ok<T> = { ok: true; value: T };
export type Err = { ok: false; code: string; message: string; details?: Record<string, unknown> };
export type Result<T> = Ok<T> | Err;

export const ok = <T>(value: T): Ok<T> => ({ ok: true, value });
export const err = (code: string, message: string, details?: Record<string, unknown>): Err =>
  details === undefined ? { ok: false, code, message } : { ok: false, code, message, details };
