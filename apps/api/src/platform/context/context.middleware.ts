import { randomUUID } from 'node:crypto';
import { Injectable, type NestMiddleware } from '@nestjs/common';
import { RequestContext } from './request-context.js';

interface Req {
  headers: Record<string, string | string[] | undefined>;
  ip?: string;
}
interface Res {
  setHeader(name: string, value: string): void;
}

/** Opens the request context (request id, ip) before guards run. */
@Injectable()
export class ContextMiddleware implements NestMiddleware {
  use(req: Req, res: Res, next: () => void): void {
    const incoming = req.headers['x-request-id'];
    const requestId =
      typeof incoming === 'string' && /^[\w-]{8,64}$/.test(incoming) ? incoming : randomUUID();
    res.setHeader('x-request-id', requestId);
    RequestContext.run({ requestId, ip: req.ip, actor: { type: 'anonymous' }, cache: new Map() }, next);
  }
}
