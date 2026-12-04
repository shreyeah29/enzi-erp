import { createHash } from 'node:crypto';
import {
  type CallHandler,
  type ExecutionContext,
  Inject,
  Injectable,
  type NestInterceptor,
} from '@nestjs/common';
import { from, lastValueFrom, type Observable } from 'rxjs';
import { RequestContext } from '../context/request-context.js';
import { Db } from '../db/db.js';
import { AppError } from '../errors/app-error.js';

interface Req {
  method: string;
  url: string;
  body: unknown;
  headers: Record<string, string | string[] | undefined>;
}
interface Res {
  statusCode: number;
  status(c: number): void;
}

/**
 * Idempotency-Key support (spec §7.5): a retried POST with the same key and body replays the stored response;
 * the same key with a different body is rejected. Keys are kept 24 h. Required on store/field/commerce surfaces.
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(@Inject(Db) private readonly db: Db) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<Req>();
    const res = context.switchToHttp().getResponse<Res>();
    const key = req.headers['idempotency-key'];
    const path = req.url.split('?')[0] ?? '';
    const required =
      req.method === 'POST' && /^\/api\/v1\/(store|field|commerce)\//.test(path) && !/\/auth\//.test(path);
    if (req.method !== 'POST' || typeof key !== 'string') {
      if (required)
        throw AppError.badRequest('IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header is required');
      return next.handle();
    }
    if (!/^[\w-]{8,100}$/.test(key))
      throw AppError.badRequest(
        'IDEMPOTENCY_KEY_INVALID',
        'Idempotency-Key must be 8-100 characters [A-Za-z0-9_-]',
      );
    return from(this.run(key, path, req, res, next));
  }

  private async run(key: string, path: string, req: Req, res: Res, next: CallHandler): Promise<unknown> {
    const actor = RequestContext.actor();
    const scope = `${actor.type}:${actor.id ?? '-'}:${path}`;
    const hash = createHash('sha256')
      .update(JSON.stringify(req.body ?? null))
      .digest('hex');
    await this.db.query(`DELETE FROM intg.idempotency_key WHERE created_at < now() - interval '24 hours'`);
    const inserted = await this.db.one(
      `INSERT INTO intg.idempotency_key (key, actor_id, scope, request_hash) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING key`,
      [key, actor.id ?? null, scope, hash],
    );
    if (!inserted) {
      const prev = await this.db.one<{
        request_hash: string;
        response_status: number | null;
        response_body: unknown;
      }>(
        `SELECT request_hash, response_status, response_body FROM intg.idempotency_key WHERE scope = $1 AND key = $2`,
        [scope, key],
      );
      if (prev?.request_hash !== hash)
        throw AppError.rule(
          'IDEMPOTENCY_KEY_REUSED',
          'This Idempotency-Key was used with a different request',
        );
      if (prev.response_status === null)
        throw AppError.conflict('REQUEST_IN_PROGRESS', 'The original request is still being processed');
      res.status(prev.response_status);
      return prev.response_body;
    }
    try {
      const body = await lastValueFrom(next.handle(), { defaultValue: null });
      await this.db.query(
        `UPDATE intg.idempotency_key SET response_status = $3, response_body = $4 WHERE scope = $1 AND key = $2`,
        [scope, key, res.statusCode, JSON.stringify(body ?? null)],
      );
      return body;
    } catch (e) {
      await this.db.query(`DELETE FROM intg.idempotency_key WHERE scope = $1 AND key = $2`, [scope, key]);
      throw e;
    }
  }
}
