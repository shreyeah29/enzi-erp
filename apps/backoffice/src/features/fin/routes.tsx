import type { ModuleRoute } from '../../shell/module-route.js';
import { SupplierInvoiceCreatePage } from './ApCreatePage.js';
import { SupplierInvoiceDetailPage, SupplierInvoicesPage } from './ApPages.js';
import { AccountsPage, JournalDetailPage, JournalsPage } from './LedgerPages.js';
import { PaymentRunDetailPage, PaymentRunsPage } from './PaymentRunPages.js';
import {
  ApAgeingPage,
  IntercompanyInvoiceDetailPage,
  IntercompanyInvoicesPage,
  PeriodClosePage,
  TrialBalancePage,
} from './ReportPages.js';

/** FIN pages; permissions match the API's @RequirePermission on each page's main endpoint. */
export const routes: ModuleRoute[] = [
  { path: '/finance/accounts', component: AccountsPage, permission: 'fin.gl.view' },
  { path: '/finance/journals', component: JournalsPage, permission: 'fin.gl.view' },
  { path: '/finance/journals/$id', component: JournalDetailPage, permission: 'fin.gl.view' },
  { path: '/finance/supplier-invoices', component: SupplierInvoicesPage, permission: 'fin.ap.view' },
  {
    path: '/finance/supplier-invoices/new',
    component: SupplierInvoiceCreatePage,
    permission: 'fin.ap.create',
  },
  { path: '/finance/supplier-invoices/$id', component: SupplierInvoiceDetailPage, permission: 'fin.ap.view' },
  { path: '/finance/payment-runs', component: PaymentRunsPage, permission: 'fin.ap.view' },
  { path: '/finance/payment-runs/$id', component: PaymentRunDetailPage, permission: 'fin.ap.view' },
  { path: '/finance/intercompany', component: IntercompanyInvoicesPage, permission: 'fin.ic.view' },
  { path: '/finance/intercompany/$id', component: IntercompanyInvoiceDetailPage, permission: 'fin.ic.view' },
  { path: '/finance/trial-balance', component: TrialBalancePage, permission: 'fin.report.view' },
  { path: '/finance/ap-ageing', component: ApAgeingPage, permission: 'fin.report.view' },
  { path: '/finance/period-close', component: PeriodClosePage, permission: 'fin.gl.view' },
];
