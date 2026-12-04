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
import { useDevice } from './device/DeviceProvider.js';
import { DeviceSetupPage } from './device/DeviceSetupPage.js';
import { CountPage, PickPage, PutawayPage, ReceivePage } from './features/handheld/HandheldPages.js';
import { PunchPage } from './features/hr/PunchPage.js';
import { AdjustmentsPage } from './features/storeops/AdjustmentsPage.js';
import { ExceptionsPage } from './features/storeops/ExceptionsPage.js';
import { TransfersPage } from './features/storeops/TransfersPage.js';
import { VoidsPage } from './features/voids/VoidsPage.js';
import { ReturnsPage } from './features/returns/ReturnsPage.js';
import { SellPage } from './features/sell/SellPage.js';
import { SessionPage } from './features/session/SessionPage.js';
import { StockPage } from './features/stock/StockPage.js';
import { NAV } from './shell/nav.js';
import { StoreLayout } from './shell/StoreLayout.js';

/** Signed-out users see sign-in on any URL; a device that is not set up sees the device set-up first. */
function Root() {
  const { status } = useAuth();
  const { device } = useDevice();
  if (status === 'initialising')
    return (
      <Center mih="100vh">
        <Loader aria-label="Loading" />
      </Center>
    );
  if (status === 'anonymous') return <LoginPage />;
  if (status === 'mfa_enrolment') return <MfaEnrolPage />;
  if (!device) return <DeviceSetupPage />;
  return (
    <StoreLayout>
      <Outlet />
    </StoreLayout>
  );
}

function NoAccess() {
  return (
    <Alert color="yellow" title="Not available here">
      Your role or this device does not use this screen. Ask the Store Manager or IT if you need it.
    </Alert>
  );
}

/** Home: the first screen this user may open on this device (role-first home, spec §12.1). */
function Home() {
  const { can } = useAuth();
  const { device } = useDevice();
  const first = NAV.find((n) => device && n.modes.includes(device.mode) && can(n.permission));
  if (!first) return <Text>Your account has no ENZI Store screens on this device.</Text>;
  return <Navigate to={first.to} replace />;
}

type Page = () => ReactNode;
function guarded(path: string, Page: Page): Page {
  const item = NAV.find((n) => n.to === path)!;
  function Guarded() {
    const { can } = useAuth();
    const { device } = useDevice();
    return can(item.permission) && device && item.modes.includes(device.mode) ? <Page /> : <NoAccess />;
  }
  return Guarded;
}

const rootRoute = createRootRoute({
  component: Root,
  notFoundComponent: () => <Text>Page not found.</Text>,
});
const page = (path: string, Page: Page) =>
  createRoute({ getParentRoute: () => rootRoute, path, component: guarded(path, Page) });

const routeTree = rootRoute.addChildren([
  createRoute({ getParentRoute: () => rootRoute, path: '/', component: Home }),
  page('/sell', SellPage),
  page('/returns', ReturnsPage),
  page('/session', SessionPage),
  page('/stock', StockPage),
  page('/receive', ReceivePage),
  page('/putaway', PutawayPage),
  page('/pick', PickPage),
  page('/count', CountPage),
  page('/punch', PunchPage),
  page('/voids', VoidsPage),
  page('/transfers', TransfersPage),
  page('/adjustments', AdjustmentsPage),
  page('/exceptions', ExceptionsPage),
]);

export function createAppRouter(history?: RouterHistory) {
  return createRouter({ routeTree, ...(history ? { history } : {}), defaultPreload: false });
}
