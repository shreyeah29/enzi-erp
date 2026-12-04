import { Inject, Module, type OnModuleInit } from '@nestjs/common';
import { EventBus, type OutboxEvent } from '../../platform/outbox/event-bus.js';
import { CtlModule } from '../ctl/index.js';
import { InvModule } from '../inv/index.js';
import { PimModule } from '../pim/index.js';
import { SrcModule } from '../src/index.js';
import { BinWorkService } from './bin-work.service.js';
import { PackageService } from './package.service.js';
import { PickService } from './pick.service.js';
import { ReceiptService } from './receipt.service.js';
import { WmsReportService } from './report.service.js';
import { InHouseWarehouse, THREE_PL_PORT } from './three-pl.port.js';
import { WmsController, WmsHandheldController } from './wms.controller.js';

/**
 * WMS: Warehouse Operations (spec §4.9). Receipts, putaway, picking, packing, dispatch and handheld bin work. Every
 * stock effect goes through INV; the warehouse operator sits behind ThreePlPort (OD-26, in-house by default).
 */
@Module({
  imports: [PimModule, CtlModule, InvModule, SrcModule],
  controllers: [WmsController, WmsHandheldController],
  providers: [
    ReceiptService,
    BinWorkService,
    PickService,
    PackageService,
    WmsReportService,
    // [ASM OD-26] ENZI operates the warehouse with ENZI WMS until the Founder decides otherwise.
    { provide: THREE_PL_PORT, useClass: InHouseWarehouse },
  ],
  exports: [ReceiptService, PickService, PackageService],
})
export class WmsModule implements OnModuleInit {
  constructor(
    @Inject(EventBus) private readonly bus: EventBus,
    @Inject(ReceiptService) private readonly receipts: ReceiptService,
  ) {}

  onModuleInit() {
    // A receipt discrepancy closes when its stock_difference exception is resolved in CTL (AC-21).
    this.bus.subscribe('ctl.exception.resolved', 'wms.discrepancy_resolved', async (e: OutboxEvent) => {
      await this.receipts.onExceptionResolved(e.aggregateId, String(e.payload.reasonCode ?? 'FIXED'));
    });
  }
}
