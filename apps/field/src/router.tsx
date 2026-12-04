import { Alert, Center, Loader, Text } from '@mantine/core';
import {
  createRootRoute,
  createRoute,
  createRouter,
  Navigate,
  Outlet,
  type RouterHistory,
} from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { useAuth } from './auth/AuthProvider.js';
import { LoginPage } from './auth/LoginPage.js';
import { MfaEnrolPage } from './auth/MfaEnrolPage.js';
import { InspectionCapturePage } from './features/inspections/InspectionCapturePage.js';
import { InspectionsPage } from './features/inspections/InspectionsPage.js';
import { AttendancePage } from './features/hr/AttendancePage.js';
import { ClaimDetailPage, ClaimsPage } from './features/hr/ClaimsPages.js';
import { TripDetailPage, TripsPage } from './features/hr/TripsPages.js';
import { OrderDetailPage, OrdersPage } from './features/production/ProductionPages.js';
import { FieldLayout } from './shell/FieldLayout.js';
import { NAV } from './shell/nav.js';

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
    <FieldLayout>
      <Outlet />
    </FieldLayout>
  );
}

function NoAccess() {
  return (
    <Alert color="yellow" title="Not available for your role">
      Ask your manager or an IT administrator if you need this screen.
    </Alert>
  );
}

/** Home: the first screen the user may open (role-first home, spec §12.1). */
function Home() {
  const { can } = useAuth();
  const first = NAV.find((n) => can(n.permission));
  if (!first) return <Text>Your account has no ENZI Field screens.</Text>;
  return <Navigate to={first.to} replace />;
}

type Page = () => ReactNode;
function guarded(permission: string, Page: Page): Page {
  function Guarded() {
    return useAuth().can(permission) ? <Page /> : <NoAccess />;
  }
  return Guarded;
}

const rootRoute = createRootRoute({
  component: Root,
  notFoundComponent: () => <Text>Page not found.</Text>,
});
const page = (path: string, Page: Page, permission: string) =>
  createRoute({ getParentRoute: () => rootRoute, path, component: guarded(permission, Page) });

const QA = 'qa.inspection.perform';
const PRD = 'prd.progress.update';
const SELF = 'hr.self.use';

const routeTree = rootRoute.addChildren([
  createRoute({ getParentRoute: () => rootRoute, path: '/', component: Home }),
  page('/inspections', InspectionsPage, QA),
  page('/inspections/$id', InspectionCapturePage, QA),
  page('/production', OrdersPage, PRD),
  page('/production/$poId', OrderDetailPage, PRD),
  page('/trips', TripsPage, SELF),
  page('/trips/$id', TripDetailPage, SELF),
  page('/claims', ClaimsPage, SELF),
  page('/claims/$id', ClaimDetailPage, SELF),
  page('/attendance', AttendancePage, SELF),
]);

export function createAppRouter(history?: RouterHistory) {
  return createRouter({ routeTree, ...(history ? { history } : {}), defaultPreload: false });
}
