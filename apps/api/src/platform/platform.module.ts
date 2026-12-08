import { Global, Inject, Module, type OnModuleInit } from '@nestjs/common';
import { AuditController } from './audit/audit.controller.js';
import { AuditService } from './audit/audit.service.js';
import { ENV, type Env } from './config/env.js';
import { FilesController } from './doc/files.controller.js';
import { FilesService } from './doc/files.service.js';
import { PassThroughVirusScan, VIRUS_SCAN } from './doc/file-checks.js';
import { LocalDiskStorage, OBJECT_STORAGE } from './doc/storage.js';
import { AccessService } from './iam/access.service.js';
import { AuthController } from './iam/auth.controller.js';
import { AuthService } from './iam/auth.service.js';
import { ReencryptService } from './iam/reencrypt.service.js';
import { UsersController } from './iam/users.controller.js';
import { UsersService } from './iam/users.service.js';
import { IntegrationController } from './intg/intg.controller.js';
import { Scheduler } from './jobs/scheduler.js';
import { MESSAGE_PROVIDER } from './msg/messaging.service.js';
import { MessagingController } from './msg/messaging.controller.js';
import { MessagingService } from './msg/messaging.service.js';
import { MessagingWebhookController } from './msg/messaging-webhook.controller.js';
import { messageProviderFromEnv, WebhookSigner } from './msg/providers.js';
import { NumberingService } from './numbering/numbering.service.js';
import { OrgController } from './org/org.controller.js';
import { OrgService } from './org/org.service.js';
import { OutboxDispatcher } from './outbox/dispatcher.js';
import { EventBus } from './outbox/event-bus.js';
import { OutboxService } from './outbox/outbox.service.js';
import { ApprovalController } from './wf/approval.controller.js';
import { ApprovalService } from './wf/approval.service.js';

const services = [
  AuditService,
  AccessService,
  AuthService,
  UsersService,
  OrgService,
  NumberingService,
  ApprovalService,
  OutboxService,
  EventBus,
  OutboxDispatcher,
  Scheduler,
  FilesService,
  MessagingService,
  ReencryptService,
];

/** PLT (spec §4.1): org, iam, wf, doc, msg, intg, audit. Global so every business module can inject it. */
@Global()
@Module({
  controllers: [
    AuthController,
    UsersController,
    OrgController,
    ApprovalController,
    AuditController,
    FilesController,
    MessagingController,
    MessagingWebhookController,
    IntegrationController,
  ],
  providers: [
    ...services,
    {
      provide: OBJECT_STORAGE,
      inject: [ENV],
      useFactory: (env: Env) =>
        new LocalDiskStorage(env.FILE_STORAGE_DIR, env.PUBLIC_BASE_URL, env.JWT_SECRET),
    },
    // M7: no scanner chosen yet; the pass-through adapter is refused in production (adapter guard).
    { provide: VIRUS_SCAN, useValue: new PassThroughVirusScan() },
    // I4-I6: adapter per channel from the environment, `log` by default (providers not chosen, OD-25).
    { provide: MESSAGE_PROVIDER, inject: [ENV], useFactory: (env: Env) => messageProviderFromEnv(env) },
    { provide: WebhookSigner, inject: [ENV], useFactory: (env: Env) => new WebhookSigner(env) },
  ],
  exports: [...services, OBJECT_STORAGE, VIRUS_SCAN, MESSAGE_PROVIDER, WebhookSigner],
})
export class PlatformModule implements OnModuleInit {
  constructor(
    @Inject(Scheduler) private readonly scheduler: Scheduler,
    @Inject(OutboxDispatcher) private readonly dispatcher: OutboxDispatcher,
    @Inject(MessagingService) private readonly messaging: MessagingService,
    @Inject(ApprovalService) private readonly approvals: ApprovalService,
    @Inject(FilesService) private readonly files: FilesService,
    @Inject(ReencryptService) private readonly reencrypt: ReencryptService,
  ) {}

  onModuleInit() {
    this.scheduler.register({
      code: 'plt.outbox_dispatch',
      every: 1_000,
      run: async () => void (await this.dispatcher.drain(3)),
    });
    this.scheduler.register({
      code: 'plt.message_dispatch',
      every: 5_000,
      run: async () => ({ sent: await this.messaging.dispatchQueued() }),
    });
    this.scheduler.register({
      code: 'plt.approval_escalation',
      every: 15 * 60_000,
      run: async () => ({ escalated: await this.approvals.escalateOverdue() }),
    });
    this.scheduler.register({
      code: 'plt.retention_purge',
      dailyAt: '03:00',
      run: async () => ({ purged: await this.files.purgeExpired() }),
    });
    // §13.3 key rotation: RESTRICTED values still under a retired key (or legacy v1) move to the current key.
    // Modules register their own columns; the platform registers the MFA secret. [ASM] Nightly, after the purge.
    this.reencrypt.register({ table: 'iam."user"', columns: ['mfa_secret'], storage: 'text' });
    this.scheduler.register({
      code: 'plt.reencrypt',
      dailyAt: '03:30',
      run: async () => ({ ...(await this.reencrypt.run()) }),
    });
  }
}
