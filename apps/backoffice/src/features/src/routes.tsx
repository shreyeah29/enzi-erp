import type { ModuleRoute } from '../../shell/module-route.js';
import { ContractDetailPage, ContractsPage } from './ContractsPages.js';
import { PoCreatePage } from './PoCreatePage.js';
import { SupplierDetailPage, SuppliersPage } from './SuppliersPages.js';

// The PO list and detail routes stay in router.tsx; `/new` is matched before `$id` by the router's ranking.
export const routes: ModuleRoute[] = [
  { path: '/sourcing/suppliers', component: SuppliersPage, permission: 'src.supplier.view' },
  { path: '/sourcing/suppliers/$id', component: SupplierDetailPage, permission: 'src.supplier.view' },
  { path: '/sourcing/contracts', component: ContractsPage, permission: 'src.supplier.view' },
  { path: '/sourcing/contracts/$id', component: ContractDetailPage, permission: 'src.supplier.view' },
  { path: '/sourcing/purchase-orders/new', component: PoCreatePage, permission: 'src.po.create' },
];
