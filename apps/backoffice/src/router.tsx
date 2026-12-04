import { Center, Loader } from '@mantine/core';
import {
  createRootRoute,
  createRoute,
  createRouter,
  type RouterHistory,
  Outlet,
} from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { useAuth } from './auth/AuthProvider.js';
import { LoginPage } from './auth/LoginPage.js';
import { MfaEnrolPage } from './auth/MfaEnrolPage.js';
import { ComingSoon, NoAccess } from './components/ComingSoon.js';
import { PageHeader } from './components/ListPage.js';
import { RolesPage, DevicesPage } from './features/access/RolesDevicesPages.js';
import { UsersPage } from './features/access/UsersPage.js';
import { AuditLogPage, IntegrationPage } from './features/admin/AdminPages.js';
import {
  ApprovalDetailPage,
  ApprovalsInboxPage,
  MyApprovalsPage,
} from './features/approvals/ApprovalsPages.js';
import { ExceptionDetailPage, ExceptionsPage } from './features/ctl/ExceptionsPages.js';
import { SampleDetailPage, SamplesPage, TechPackDetailPage, TechPacksPage } from './features/dev/DevPages.js';
import { HomePage } from './features/home/HomePage.js';
import { LegalEntitiesPage, LocationsPage, TaxRegistrationsPage } from './features/org/EntityPages.js';
import { FiscalPeriodsPage } from './features/org/FiscalPeriodsPage.js';
import { CurrenciesPage, NumberSeriesPage, ReasonCodesPage, UomsPage } from './features/org/MasterPages.js';
import { MaterialsPage } from './features/pim/MaterialsPage.js';
import { PriceChangesPage } from './features/pim/PriceChangesPage.js';
import { StyleDetailPage, StylesPage } from './features/pim/StylesPages.js';
import { MODULE_ROUTES } from './features/routes.js';
import { PurchaseOrderDetailPage, PurchaseOrdersPage } from './features/src/PurchaseOrdersPages.js';
import { AppLayout } from './shell/AppLayout.js';
import { LATER_ITEMS } from './shell/nav.js';

/** Signed-out users see sign-in on any URL and land on that URL after signing in. */
function Root() {
  const { status } = useAuth();
  if (status === 'initialising')
    return (
      <Center mih="100vh">
        <Loader aria-label="Loading" />
      </Center>
    );
  if (status === 'anonymous') return <LoginPage />;
  if (status === 'mfa_enrolment') return <MfaEnrolPage />;
  return (
    <AppLayout>
      <Outlet />
    </AppLayout>
  );
}

/** Route guard: pages need the permission their API endpoint requires (the API checks again). */
type Page = () => ReactNode;

function guarded(permission: string | undefined, Page: Page): Page {
  function Guarded() {
    const { can } = useAuth();
    return can(permission) ? <Page /> : <NoAccess />;
  }
  return Guarded;
}

function NotFound() {
  return <PageHeader title="Page not found" description="Use the navigation on the left." />;
}

const rootRoute = createRootRoute({ component: Root, notFoundComponent: NotFound });
const page = (path: string, Page: Page, permission?: string) =>
  createRoute({ getParentRoute: () => rootRoute, path, component: guarded(permission, Page) });

const routeTree = rootRoute.addChildren([
  page('/', HomePage),
  page('/approvals', ApprovalsInboxPage, 'wf.approval.view'),
  page('/approvals/mine', MyApprovalsPage, 'wf.approval.view'),
  page('/approvals/$id', ApprovalDetailPage, 'wf.approval.view'),
  page('/control-tower/exceptions', ExceptionsPage, 'ctl.exception.view'),
  page('/control-tower/exceptions/$id', ExceptionDetailPage, 'ctl.exception.view'),
  page('/pim/styles', StylesPage, 'pim.style.view'),
  page('/pim/styles/$id', StyleDetailPage, 'pim.style.view'),
  page('/pim/materials', MaterialsPage, 'pim.style.view'),
  page('/pim/prices', PriceChangesPage, 'pim.price.view'),
  page('/design/tech-packs', TechPacksPage, 'dev.techpack.view'),
  page('/design/tech-packs/$id', TechPackDetailPage, 'dev.techpack.view'),
  page('/design/samples', SamplesPage, 'dev.sample.view'),
  page('/design/samples/$id', SampleDetailPage, 'dev.sample.view'),
  page('/sourcing/purchase-orders', PurchaseOrdersPage, 'src.po.view'),
  page('/sourcing/purchase-orders/$id', PurchaseOrderDetailPage, 'src.po.view'),
  page('/org/legal-entities', LegalEntitiesPage, 'org.legal_entity.view'),
  page('/org/tax-registrations', TaxRegistrationsPage, 'org.legal_entity.view'),
  page('/org/locations', LocationsPage, 'org.location.view'),
  page('/org/currencies', CurrenciesPage, 'org.fx.view'),
  page('/org/uoms', UomsPage, 'org.location.view'),
  page('/org/reason-codes', ReasonCodesPage, 'org.location.view'),
  page('/org/number-series', NumberSeriesPage, 'org.number_series.manage'),
  page('/finance/fiscal-periods', FiscalPeriodsPage, 'org.legal_entity.view'),
  page('/admin/users', UsersPage, 'iam.user.view'),
  page('/admin/roles', RolesPage, 'iam.user.view'),
  page('/admin/devices', DevicesPage, 'iam.device.manage'),
  page('/admin/audit-log', AuditLogPage, 'audit.log.view'),
  page('/admin/integration', IntegrationPage, 'intg.admin'),
  ...MODULE_ROUTES.map((r) => page(r.path, r.component, r.permission)),
  ...LATER_ITEMS.filter(({ item }) => !MODULE_ROUTES.some((r) => r.path === item.to)).map(({ group, item }) =>
    page(item.to, () => <ComingSoon title={item.label} description={group} />),
  ),
]);

export function createAppRouter(history?: RouterHistory) {
  return createRouter({ routeTree, ...(history ? { history } : {}), defaultPreload: false });
}
