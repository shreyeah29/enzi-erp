import { Inject, Module, type OnModuleInit } from '@nestjs/common';
import { Scheduler } from '../../platform/jobs/scheduler.js';
import { CtlModule } from '../ctl/index.js';
import { PimModule } from '../pim/index.js';
import { AdjustmentService } from './adjustment.service.js';
import { CountService } from './count.service.js';
import { InvController } from './inv.controller.js';
import { StockService } from './stock.service.js';
import { TransferService } from './transfer.service.js';

/**
 * INV: Inventory (spec §4.8). The only owner of stock quantities and value: ledger, balances, weighted-average cost,
 * bins, reservations, transfers, counts, adjustments and online availability.
 */
@Module({
  imports: [PimModule, CtlModule],
  controllers: [InvController],
  providers: [StockService, TransferService, CountService, AdjustmentService],
  exports: [StockService, TransferService, CountService],
})
export class InvModule implements OnModuleInit {
  constructor(
    @Inject(Scheduler) private readonly scheduler: Scheduler,
    @Inject(StockService) private readonly stock: StockService,
  ) {}

  onModuleInit() {
    this.scheduler.register({
      code: 'inv.reservation_expiry',
      every: 5 * 60_000,
      run: async () => ({ expired: await this.stock.expireReservations() }),
    });
  }
}
