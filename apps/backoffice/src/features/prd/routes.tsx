import type { ModuleRoute } from '../../shell/module-route.js';
import { DelaysPage, ProductionBoardPage, ProductionOrderPage } from './ProductionPages.js';

export const routes: ModuleRoute[] = [
  { path: '/production/board', component: ProductionBoardPage, permission: 'prd.view' },
  { path: '/production/orders/$poId', component: ProductionOrderPage, permission: 'prd.view' },
  { path: '/production/delays', component: DelaysPage, permission: 'prd.view' },
];
