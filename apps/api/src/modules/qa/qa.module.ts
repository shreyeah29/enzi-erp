import { Inject, Module, type OnModuleInit } from '@nestjs/common';
import { ApprovalService } from '../../platform/wf/approval.service.js';
import { CtlModule } from '../ctl/index.js';
import { DevModule } from '../dev/index.js';
import { PimModule } from '../pim/index.js';
import { SrcModule } from '../src/index.js';
import { DISPOSITION_SUBJECT, InspectionService } from './inspection.service.js';
import { QaController, QaFieldController } from './qa.controller.js';
import { QaReportService } from './report.service.js';
import { QaSetupService } from './setup.service.js';

/**
 * QA: Quality Assurance (spec §4.5). Sampling plans (ISO 2859-1, AQL 4.0 General II by default), defect catalogue,
 * inspections against PO lines with defects, measurements and photos, release of passed quantity to SRC
 * (`qa.lot.released`), failure disposition and re-inspection after rework.
 */
@Module({
  imports: [PimModule, DevModule, SrcModule, CtlModule],
  controllers: [QaController, QaFieldController],
  providers: [QaSetupService, InspectionService, QaReportService],
  exports: [QaSetupService, InspectionService],
})
export class QaModule implements OnModuleInit {
  constructor(
    @Inject(ApprovalService) private readonly approvals: ApprovalService,
    @Inject(InspectionService) private readonly inspections: InspectionService,
  ) {}

  onModuleInit() {
    // Special use of failed goods (DQ 3.9); the policy is inactive until OD-34 is decided.
    this.approvals.registerHandler(DISPOSITION_SUBJECT, {
      onApproved: (o) => this.inspections.onSpecialUseDecided(o, true),
      onRejected: (o) => this.inspections.onSpecialUseDecided(o, false),
    });
  }
}
