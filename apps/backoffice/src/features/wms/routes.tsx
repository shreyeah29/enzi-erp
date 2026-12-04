import type { ModuleRoute } from '../../shell/module-route.js';
import { ManifestDetailPage, ManifestsPage, PackageDetailPage, PackagesPage } from './PackagesPages.js';
import { ReceiptDetailPage, ReceiptsPage } from './ReceiptsPages.js';
import { PickListDetailPage, PickListsPage, PutawayPage } from './TaskPages.js';

export const routes: ModuleRoute[] = [
  { path: '/warehouse/receipts', component: ReceiptsPage, permission: 'wms.receipt.view' },
  { path: '/warehouse/receipts/$id', component: ReceiptDetailPage, permission: 'wms.receipt.view' },
  { path: '/warehouse/putaway', component: PutawayPage, permission: 'wms.putaway.execute' },
  { path: '/warehouse/picks', component: PickListsPage, permission: 'wms.pick.view' },
  { path: '/warehouse/picks/$id', component: PickListDetailPage, permission: 'wms.pick.view' },
  { path: '/warehouse/packages', component: PackagesPage, permission: 'wms.pick.view' },
  { path: '/warehouse/packages/$id', component: PackageDetailPage, permission: 'wms.pick.view' },
  { path: '/warehouse/manifests', component: ManifestsPage, permission: 'wms.pick.view' },
  { path: '/warehouse/manifests/$id', component: ManifestDetailPage, permission: 'wms.pick.view' },
];
