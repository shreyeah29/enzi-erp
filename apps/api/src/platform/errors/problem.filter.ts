import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import type { Problem } from '@enzi/contracts';
import { ZodError } from 'zod';
import { RequestContext } from '../context/request-context.js';
import { AppError } from './app-error.js';

interface Res {
  status(code: number): Res;
  type(t: string): Res;
  setHeader(name: string, value: string): void;
  send(body: unknown): void;
}

/** Maps every error to application/problem+json (spec §7.5). */
@Catch()
export class ProblemFilter implements ExceptionFilter {
  private readonly log = new Logger('Problem');

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Res>();
    const p = this.toProblem(exception);
    p.requestId = RequestContext.current().requestId;
    if (p.status >= 500) this.log.error(exception instanceof Error ? exception.stack : String(exception));
    res.status(p.status).type('application/problem+json').send(JSON.stringify(p));
  }

  toProblem(e: unknown): Problem {
    if (e instanceof AppError) {
      return {
        type: `https://enzi.dev/problems/${e.code.toLowerCase().replace(/_/g, '-')}`,
        title: e.message,
        status: e.status,
        code: e.code,
        ...(e.details ? { detail: JSON.stringify(e.details) } : {}),
        ...(e.fieldErrors ? { errors: e.fieldErrors } : {}),
      };
    }
    if (e instanceof ZodError) {
      return {
        type: 'https://enzi.dev/problems/validation-failed',
        title: 'Request validation failed',
        status: 400,
        code: 'VALIDATION_FAILED',
        errors: e.issues.map((i) => ({ field: i.path.join('.'), message: i.message })),
      };
    }
    if (e instanceof HttpException) {
      const status = e.getStatus();
      return {
        type: 'about:blank',
        title: e.message,
        status,
        code: status === 404 ? 'ROUTE_NOT_FOUND' : `HTTP_${status}`,
      };
    }
    const pg = e as { code?: string; constraint?: string; detail?: string; message?: string };
    if (typeof pg?.code === 'string' && /^[0-9A-Z]{5}$/.test(pg.code)) {
      const map: Record<string, [number, string, string]> = {
        '23505': [409, 'DUPLICATE', 'A record with the same unique value already exists'],
        '23503': [409, 'REFERENCE_INVALID', 'A referenced record does not exist or is still in use'],
        '23514': [422, 'CHECK_VIOLATION', 'A value breaks a data rule'],
        '23P01': [409, 'OVERLAP', 'The record overlaps an existing one'],
        '23502': [400, 'REQUIRED_VALUE_MISSING', 'A required value is missing'],
        '42501': [403, 'IMMUTABLE_RECORD', 'This record cannot be changed'],
        '22P02': [400, 'INVALID_VALUE', 'A value has the wrong format'],
        '22003': [400, 'VALUE_OUT_OF_RANGE', 'A value is out of range'],
        '40001': [409, 'CONCURRENT_UPDATE', 'Concurrent update, please retry'],
      };
      const m = map[pg.code];
      if (m) {
        return {
          type: `https://enzi.dev/problems/${m[1].toLowerCase().replace(/_/g, '-')}`,
          title: m[2],
          status: m[0],
          code: m[1],
          ...(pg.constraint ? { detail: `constraint ${pg.constraint}` } : {}),
        };
      }
    }
    return { type: 'about:blank', title: 'Internal server error', status: 500, code: 'INTERNAL_ERROR' };
  }
}
