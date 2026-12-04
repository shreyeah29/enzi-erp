// Public surface of QA. Other modules import only from here (spec §7.3 rule 1).
export { QaModule } from './qa.module.js';
export { InspectionService, inspectionLifecycle, type InspectionStatus } from './inspection.service.js';
export { QaSetupService, type LotPlan } from './setup.service.js';
export { computeResult, type BandLimits, type DefectCounts, type InspectionResult } from './sampling.js';
