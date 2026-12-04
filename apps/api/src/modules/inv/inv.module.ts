import { Inject, Module, type OnModuleInit } from '@nestjs/common';
import { Scheduler } from '../../platform/jobs/scheduler.js';
import { CtlModule } from '../ctl/index.js';
import { FinModule, GstComplianceService } from '../fin/index.js';
import { PimModule } from '../pim/index.js';
import { AdjustmentService } from './adjustment.service.js';
import { CountService } from './count.service.js';
import { InvStoreController } from './inv-store.controller.js';
import { InvController } from './inv.controller.js';
import { StockService } from './stock.service.js';
import { TransferService } from './transfer.service.js';

/**
 * INV: Inventory (spec §4.8). The only owner of stock quantities and value: ledger, balances, weighted-average cost,
 * bins, reservations, transfers, counts, adjustments and online availability.
 */
@Module({
  imports: [PimModule, CtlModule, FinModule],
  controllers: [InvController, InvStoreController],
  providers: [StockService, TransferService, CountService, AdjustmentService],
  exports: [StockService, TransferService, CountService],
})
export class InvModule implements OnModuleInit {
  constructor(
    @Inject(Scheduler) private readonly scheduler: Scheduler,
    @Inject(StockService) private readonly stock: StockService,
    @Inject(TransferService) private readonly transfers: TransferService,
    @Inject(GstComplianceService) private readonly gst: GstComplianceService,
  ) {}

  onModuleInit() {
    // FIN (spec §9.2 I7): an inter-GSTIN transfer at or above the threshold needs a generated e-way bill to dispatch.
    this.transfers.registerDispatchGuard((c) => this.gst.assertDispatchAllowed(c));
    this.scheduler.register({
      code: 'inv.reservation_expiry',
      every: 5 * 60_000,
      run: async () => ({ expired: await this.stock.expireReservations() }),
    });
  }
}
