import { FinModule } from './fin/index.js';
import { PimModule } from './pim/index.js';

/** Business modules (spec §3.2). Each module registers itself here; one line per module. */
export const BUSINESS_MODULES = [FinModule, PimModule];
