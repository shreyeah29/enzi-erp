import { Inject, Module, type OnModuleInit } from '@nestjs/common';
import { ReencryptService } from '../../platform/iam/reencrypt.service.js';
import { Scheduler } from '../../platform/jobs/scheduler.js';
import { MessagingService } from '../../platform/msg/messaging.service.js';
import { EventBus, type OutboxEvent } from '../../platform/outbox/event-bus.js';
import { ApprovalService } from '../../platform/wf/approval.service.js';
import { CrmAdminController, CrmCommerceController, CrmStoreController } from './crm.controller.js';
import { CustomerService } from './customer.service.js';
import { ADJUSTMENT_SUBJECT, LoyaltyService } from './loyalty.service.js';
import { OtpService } from './otp.service.js';
import { MERGE_SUBJECT, PrivacyService } from './privacy.service.js';

type P = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const amountOf = (p: P): string | undefined =>
  str(p.pointsEligibleAmount) ?? str(p.netPaidAmount) ?? str(p.netAmount);

/**
 * CRM: Customers & Loyalty (spec §4.14). Registers the consent checker (AC-42), the POINTS_ADJUSTMENT and
 * CUSTOMER_MERGE approval handlers, the points expiry / reminder / birthday / offer-expiry jobs, and subscribers that
 * earn on `pos.sale.completed` and `om.fulfilment.delivered` and reverse / restore on `rtn.return.completed`.
 */
@Module({
  controllers: [CrmAdminController, CrmStoreController, CrmCommerceController],
  providers: [OtpService, CustomerService, LoyaltyService, PrivacyService],
  exports: [OtpService, CustomerService, LoyaltyService, PrivacyService],
})
export class CrmModule implements OnModuleInit {
  constructor(
    @Inject(Scheduler) private readonly scheduler: Scheduler,
    @Inject(ReencryptService) private readonly reencrypt: ReencryptService,
    @Inject(EventBus) private readonly bus: EventBus,
    @Inject(ApprovalService) private readonly approvals: ApprovalService,
    @Inject(MessagingService) private readonly messaging: MessagingService,
    @Inject(CustomerService) private readonly customers: CustomerService,
    @Inject(LoyaltyService) private readonly loyalty: LoyaltyService,
    @Inject(PrivacyService) private readonly privacy: PrivacyService,
  ) {}

  onModuleInit() {
    // §13.3 key rotation: customer PII (plt.reencrypt).
    this.reencrypt.register({
      table: 'crm.customer',
      columns: ['phone_enc', 'first_name_enc', 'last_name_enc', 'email_enc', 'birth_date_enc'],
      storage: 'bytea',
    });
    this.reencrypt.register({ table: 'crm.customer_address', columns: ['address_enc'], storage: 'bytea' });
    this.messaging.registerConsentChecker((customerId, channel) =>
      this.customers.hasMarketingConsent(customerId, channel),
    );
    this.approvals.registerHandler(ADJUSTMENT_SUBJECT, {
      onApproved: (o) => this.loyalty.onAdjustmentDecided(o, true),
      onRejected: (o) => this.loyalty.onAdjustmentDecided(o, false),
    });
    this.approvals.registerHandler(MERGE_SUBJECT, {
      onApproved: (o) => this.privacy.onMergeDecided(o, true),
      onRejected: (o) => this.privacy.onMergeDecided(o, false),
    });

    this.scheduler.register({
      code: 'crm.points_expiry',
      dailyAt: '00:15',
      run: async () => ({ expiredLots: await this.loyalty.expireLots() }),
    });
    this.scheduler.register({
      code: 'crm.points_expiry_reminder',
      dailyAt: '10:00',
      run: async () => this.loyalty.remindExpiring(),
    });
    this.scheduler.register({
      code: 'crm.birthday_offers',
      dailyAt: '09:00',
      run: async () => ({ issued: await this.loyalty.issueBirthdayOffers() }),
    });
    this.scheduler.register({
      code: 'crm.offer_expiry',
      dailyAt: '00:30',
      run: async () => ({ expired: await this.loyalty.expireOffers() }),
    });

    // Earn after the sale completes (POS) or per delivered fulfilment (OMS, [ARCH] no earn on cancelled orders).
    const earnOn = (sourceType: string, idKeys: string[]) => async (e: OutboxEvent) => {
      const p = e.payload as P;
      const customerId = str(p.customerId);
      const amount = amountOf(p);
      const id = idKeys.map((k) => str(p[k])).find(Boolean) ?? e.aggregateId;
      if (customerId && amount) await this.loyalty.earn(customerId, { type: sourceType, id }, amount);
    };
    this.bus.subscribe('pos.sale.completed', 'crm.earn', earnOn('pos.sale', ['saleId']));
    this.bus.subscribe('om.fulfilment.delivered', 'crm.earn', earnOn('om.fulfilment', ['fulfilmentId']));
    this.bus.subscribe('rtn.return.completed', 'crm.return', async (e) => {
      const p = e.payload as P;
      const customerId = str(p.customerId);
      const origType = str(p.originalSourceType);
      const origId = str(p.originalSourceId);
      if (!customerId || !origType || !origId) return;
      const ret = { type: 'rtn.return', id: str(p.returnId) ?? e.aggregateId };
      const original = { type: origType, id: origId };
      const returned = str(p.returnedAmount);
      if (returned) await this.loyalty.reverseEarn(customerId, original, returned, ret);
      const restore = typeof p.restorePoints === 'number' ? p.restorePoints : undefined;
      await this.loyalty.restoreRedeemed(customerId, original, ret, restore);
    });
  }
}
