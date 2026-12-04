import { Injectable } from '@nestjs/common';

export interface OutboxEvent<P = Record<string, unknown>> {
  id: string;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  payload: P;
  occurredAt: string;
}

export type EventHandler = (event: OutboxEvent) => Promise<void>;

/**
 * In-process subscriber registry (spec §7.6). Modules subscribe in onModuleInit. The dispatcher delivers each
 * outbox event to every subscriber once (idempotent per subscriber + event id), inside its own transaction.
 */
@Injectable()
export class EventBus {
  private readonly subs = new Map<string, Map<string, EventHandler>>();

  subscribe(eventType: string, subscriber: string, handler: EventHandler): void {
    let m = this.subs.get(eventType);
    if (!m) this.subs.set(eventType, (m = new Map()));
    if (m.has(subscriber)) throw new Error(`Duplicate subscriber ${subscriber} for ${eventType}`);
    m.set(subscriber, handler);
  }

  subscribersOf(eventType: string): string[] {
    return [...(this.subs.get(eventType)?.keys() ?? [])];
  }

  handler(eventType: string, subscriber: string): EventHandler | undefined {
    return this.subs.get(eventType)?.get(subscriber);
  }
}
