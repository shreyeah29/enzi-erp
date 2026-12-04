import type { ModuleRoute } from '../../shell/module-route.js';
import { CaseDetailPage, CasesPage } from './CasesPages.js';

export const routes: ModuleRoute[] = [
  { path: '/customers/cases', component: CasesPage, permission: 'cs.case.view' },
  { path: '/customers/cases/$id', component: CaseDetailPage, permission: 'cs.case.view' },
];
