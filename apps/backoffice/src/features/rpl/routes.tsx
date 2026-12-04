import type { ModuleRoute } from '../../shell/module-route.js';
import {
  AllocationPlanDetailPage,
  AllocationPlansPage,
  ReplenishmentRunDetailPage,
  ReplenishmentRunsPage,
  StockNormsPage,
} from './RplPages.js';

export const routes: ModuleRoute[] = [
  { path: '/inventory/stock-norms', component: StockNormsPage, permission: 'rpl.view' },
  { path: '/inventory/replenishment', component: ReplenishmentRunsPage, permission: 'rpl.view' },
  { path: '/inventory/replenishment/$id', component: ReplenishmentRunDetailPage, permission: 'rpl.view' },
  { path: '/inventory/allocation-plans', component: AllocationPlansPage, permission: 'rpl.view' },
  { path: '/inventory/allocation-plans/$id', component: AllocationPlanDetailPage, permission: 'rpl.view' },
];
