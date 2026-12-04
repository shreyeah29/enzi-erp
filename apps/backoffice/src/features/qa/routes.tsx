import type { ModuleRoute } from '../../shell/module-route.js';
import { InspectionDetailPage, InspectionsPage } from './InspectionsPages.js';
import { SamplingPlansPage } from './SamplingPlansPage.js';

/** The API lets inspectors (qa.inspection.perform) list too; the Back Office pages use the view permission. */
export const routes: ModuleRoute[] = [
  { path: '/quality/inspections', component: InspectionsPage, permission: 'qa.inspection.view' },
  { path: '/quality/inspections/$id', component: InspectionDetailPage, permission: 'qa.inspection.view' },
  { path: '/quality/sampling-plans', component: SamplingPlansPage, permission: 'qa.setup.view' },
];
