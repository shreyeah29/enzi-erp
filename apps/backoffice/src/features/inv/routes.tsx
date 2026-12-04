import type { ModuleRoute } from '../../shell/module-route.js';
import { AdjustmentDetailPage, AdjustmentsPage } from './AdjustmentsPages.js';
import { AdjustmentCreatePage, TransferCreatePage } from './CreatePages.js';
import { CountDetailPage, CountsPage } from './CountsPages.js';
import { MovementsPage, StockPage } from './StockPages.js';
import { TransferDetailPage, TransfersPage } from './TransfersPages.js';

export const routes: ModuleRoute[] = [
  { path: '/inventory/stock', component: StockPage, permission: 'inv.stock.view' },
  { path: '/inventory/movements', component: MovementsPage, permission: 'inv.stock.view' },
  { path: '/inventory/transfers', component: TransfersPage, permission: 'inv.transfer.view' },
  { path: '/inventory/transfers/new', component: TransferCreatePage, permission: 'inv.transfer.create' },
  { path: '/inventory/transfers/$id', component: TransferDetailPage, permission: 'inv.transfer.view' },
  { path: '/inventory/counts', component: CountsPage, permission: 'inv.count.view' },
  { path: '/inventory/counts/$id', component: CountDetailPage, permission: 'inv.count.view' },
  { path: '/inventory/adjustments', component: AdjustmentsPage, permission: 'inv.adjustment.view' },
  {
    path: '/inventory/adjustments/new',
    component: AdjustmentCreatePage,
    permission: 'inv.adjustment.request',
  },
  { path: '/inventory/adjustments/$id', component: AdjustmentDetailPage, permission: 'inv.adjustment.view' },
];
