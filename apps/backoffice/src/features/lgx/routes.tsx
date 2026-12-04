import type { ModuleRoute } from '../../shell/module-route.js';
import { DiscrepanciesPage } from './DiscrepanciesPage.js';
import { LandedCostPage, ShipmentDetailPage, ShipmentsPage } from './ShipmentsPages.js';

export const routes: ModuleRoute[] = [
  { path: '/logistics/shipments', component: ShipmentsPage, permission: 'lgx.shipment.view' },
  { path: '/logistics/shipments/$id', component: ShipmentDetailPage, permission: 'lgx.shipment.view' },
  { path: '/logistics/landed-cost', component: LandedCostPage, permission: 'lgx.shipment.view' },
  { path: '/logistics/discrepancies', component: DiscrepanciesPage, permission: 'lgx.shipment.view' },
];
