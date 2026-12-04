import { AsyncLocalStorage } from 'node:async_hooks';

export type Actor =
  | { type: 'user'; id: string; email: string; mfa: boolean }
  | { type: 'customer'; id: string }
  | { type: 'device'; id: string; userId?: string }
  | { type: 'api_client'; id: string }
  | { type: 'system'; id?: undefined }
  | { type: 'anonymous'; id?: undefined };

export interface RequestContext {
  requestId: string;
  ip?: string | undefined;
  deviceId?: string | undefined;
  actor: Actor;
  /** Per-request cache, e.g. the user's resolved permissions. */
  cache: Map<string, unknown>;
}

const als = new AsyncLocalStorage<RequestContext>();
const SYSTEM: RequestContext = { requestId: 'system', actor: { type: 'system' }, cache: new Map() };

export const RequestContext = {
  run<T>(ctx: RequestContext, fn: () => T): T {
    return als.run(ctx, fn);
  },
  /** Mutate the current context in place (the guard sets the actor after authentication). */
  enterWith(ctx: RequestContext): void {
    als.enterWith(ctx);
  },
  current(): RequestContext {
    return als.getStore() ?? SYSTEM;
  },
  actor(): Actor {
    return RequestContext.current().actor;
  },
  /** The acting staff user's id, or null for system / customer actors. Used for created_by / updated_by. */
  userId(): string | null {
    const a = RequestContext.current().actor;
    return a.type === 'user' ? a.id : a.type === 'device' ? (a.userId ?? null) : null;
  },
  /** Run as the system actor (scheduled jobs, event handlers). */
  asSystem<T>(fn: () => T, requestId = `job-${Date.now()}`): T {
    return als.run({ requestId, actor: { type: 'system' }, cache: new Map() }, fn);
  },
};
