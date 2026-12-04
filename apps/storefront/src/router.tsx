import { createRootRoute, createRoute, createRouter, Link, type RouterHistory } from '@tanstack/react-router';
import { Layout } from './components/Layout.js';
import { AccountPage } from './pages/AccountPage.js';
import { CartPage } from './pages/CartPage.js';
import { CategoryPage, HomePage } from './pages/CataloguePages.js';
import { CheckoutPage } from './pages/CheckoutPage.js';
import { ConfirmationPage, OrderDetailPage } from './pages/OrderPages.js';
import { ProductPage } from './pages/ProductPage.js';

function NotFound() {
  return (
    <section className="section narrow center">
      <h1>Page not found</h1>
      <Link to="/" className="btn">
        Back to ENZI
      </Link>
    </section>
  );
}

const root = createRootRoute({ component: Layout, notFoundComponent: NotFound });
const routes = [
  createRoute({ getParentRoute: () => root, path: '/', component: HomePage }),
  createRoute({ getParentRoute: () => root, path: '/shop/$category', component: CategoryPage }),
  createRoute({ getParentRoute: () => root, path: '/p/$code', component: ProductPage }),
  createRoute({ getParentRoute: () => root, path: '/cart', component: CartPage }),
  createRoute({ getParentRoute: () => root, path: '/checkout', component: CheckoutPage }),
  createRoute({ getParentRoute: () => root, path: '/order/$orderNo', component: ConfirmationPage }),
  createRoute({ getParentRoute: () => root, path: '/account', component: AccountPage }),
  createRoute({ getParentRoute: () => root, path: '/account/orders/$orderNo', component: OrderDetailPage }),
];

const routeTree = root.addChildren(routes);

export function createAppRouter(history?: RouterHistory) {
  return createRouter({ routeTree, history, scrollRestoration: true });
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
