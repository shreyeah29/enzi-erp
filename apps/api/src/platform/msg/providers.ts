import { createHmac, randomBytes } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { Env } from '../config/env.js';
import { type RawBodyReq, signedPayload, signWebhook, verifyWebhook } from '../http/webhook-signature.js';
import { type Channel, LogMessageProvider, type MessageProvider } from './messaging.service.js';

type Outbound = Parameters<MessageProvider['send']>[0];

/**
 * Stub adapter for a provider API (WhatsApp BSP, transactional email, DLT SMS; spec §9.2 I4-I6, OD-25). It validates
 * what the real API would refuse, returns a provider message id and records the call. No network, no SDK: the real
 * adapter replaces this class once the provider is chosen. `failNext(n)` simulates provider outages in tests.
 */
export class StubChannelProvider implements MessageProvider {
  private readonly log = new Logger('MessagesStub');
  private failures = 0;
  readonly sent: { channel: Channel; recipient: string; body: string; providerMessageId: string }[] = [];

  constructor(
    readonly name: string,
    private readonly channel: Channel,
  ) {}

  failNext(n = 1) {
    this.failures = n;
  }

  async send(m: Outbound) {
    if (this.failures > 0) {
      this.failures--;
      throw new Error(`${this.name}: provider unavailable`);
    }
    if (m.channel !== this.channel) throw new Error(`${this.name} cannot send ${m.channel}`);
    if (this.channel === 'email' && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(m.recipient))
      throw new Error(`${this.name}: invalid email address`);
    if (this.channel !== 'email' && !/^\+?\d{10,15}$/.test(m.recipient))
      throw new Error(`${this.name}: invalid phone number`);
    const providerMessageId = `${this.name}-${randomBytes(8).toString('hex')}`;
    this.sent.push({ channel: m.channel, recipient: m.recipient, body: m.body, providerMessageId });
    this.log.debug(`[${this.name}] ${m.recipient.replace(/.(?=.{4})/g, '*')}`);
    return { providerMessageId };
  }
}

/** Routes each channel to its adapter. Channels without a configured adapter use the log provider. */
export class RoutingMessageProvider implements MessageProvider {
  private readonly routes = new Map<Channel, MessageProvider>();

  constructor(readonly fallback: MessageProvider = new LogMessageProvider()) {}

  use(channel: Channel, provider: MessageProvider): this {
    this.routes.set(channel, provider);
    return this;
  }

  adapter(channel: Channel): MessageProvider {
    return this.routes.get(channel) ?? this.fallback;
  }

  send(m: Outbound) {
    return this.adapter(m.channel).send(m);
  }
}

/**
 * Provider per channel from the environment (MSG_WHATSAPP_PROVIDER, MSG_EMAIL_PROVIDER, MSG_SMS_PROVIDER). The
 * default for every channel is `log`, which never contacts anyone.
 */
export function messageProviderFromEnv(
  env: Pick<Env, 'MSG_WHATSAPP_PROVIDER' | 'MSG_EMAIL_PROVIDER' | 'MSG_SMS_PROVIDER'>,
) {
  const p = new RoutingMessageProvider();
  if (env.MSG_WHATSAPP_PROVIDER === 'bsp_stub')
    p.use('whatsapp', new StubChannelProvider('wa-bsp', 'whatsapp'));
  if (env.MSG_EMAIL_PROVIDER === 'api_stub') p.use('email', new StubChannelProvider('email-api', 'email'));
  if (env.MSG_SMS_PROVIDER === 'api_stub') p.use('sms', new StubChannelProvider('sms-dlt', 'sms'));
  return p;
}

/**
 * Delivery-status webhook signature (spec §8.2 `/webhooks/{whatsapp, email}`): `x-enzi-signature: t=..,v1=..`, an
 * HMAC-SHA256 over the timestamp and the raw body with a 5-minute replay window (SECURITY_REVIEW M8).
 * [ASM] The real adapters verify the provider's own raw-body signature scheme.
 */
export class WebhookSigner {
  private readonly secret: string;

  constructor(env: Pick<Env, 'MSG_WEBHOOK_SECRET' | 'JWT_SECRET'>) {
    this.secret =
      env.MSG_WEBHOOK_SECRET ?? createHmac('sha256', env.JWT_SECRET).update('msg.webhook').digest('hex');
  }

  /** Sign a body as the provider would (tests, sandbox). `at` defaults to now. */
  sign(body: unknown, at?: number): string {
    return signWebhook(this.secret, JSON.stringify(body), at);
  }

  verify(body: unknown, signature: string | undefined, req?: RawBodyReq): boolean {
    return verifyWebhook(this.secret, signedPayload(body, req), signature);
  }
}
