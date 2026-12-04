import type { ModuleRoute } from '../../shell/module-route.js';
import { CustomerDetailPage, CustomersPage } from './CustomersPages.js';
import { DeletionRequestDetailPage, DeletionRequestsPage } from './DeletionPages.js';
import { AdjustmentsPage, MembershipDetailPage, MembershipsPage } from './MembershipPages.js';

export const routes: ModuleRoute[] = [
  { path: '/customers/list', component: CustomersPage, permission: 'crm.customer.view' },
  { path: '/customers/list/$id', component: CustomerDetailPage, permission: 'crm.customer.view' },
  { path: '/customers/membership', component: MembershipsPage, permission: 'crm.member.view' },
  { path: '/customers/membership/$id', component: MembershipDetailPage, permission: 'crm.member.view' },
  { path: '/customers/adjustments', component: AdjustmentsPage, permission: 'crm.member.view' },
  {
    path: '/customers/deletion-requests',
    component: DeletionRequestsPage,
    permission: 'crm.privacy.deletion.manage',
  },
  {
    path: '/customers/deletion-requests/$id',
    component: DeletionRequestDetailPage,
    permission: 'crm.privacy.deletion.manage',
  },
];
