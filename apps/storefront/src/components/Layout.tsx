import { Link, Outlet } from '@tanstack/react-router';
import { useCart, useStore } from '../state/store.js';

export function Layout() {
  const { signedIn } = useStore();
  const cart = useCart();
  const count = cart.data?.lines.reduce((n, l) => n + l.qty, 0) ?? 0;
  return (
    <div className="site">
      <div className="announce">
        Free shipping across India · Prepaid orders only · Easy size changes until packed
      </div>
      <header className="header">
        <nav className="nav" aria-label="Shop">
          <Link to="/shop/$category" params={{ category: 'all' }} activeProps={{ className: 'active' }}>
            Shop all
          </Link>
          <Link to="/shop/$category" params={{ category: 'men' }} activeProps={{ className: 'active' }}>
            Men
          </Link>
          <Link to="/shop/$category" params={{ category: 'women' }} activeProps={{ className: 'active' }}>
            Women
          </Link>
        </nav>
        <Link to="/" className="logo" aria-label="ENZI home">
          ENZI
        </Link>
        <nav className="nav nav-right" aria-label="Account">
          <Link to="/account">{signedIn ? 'Account' : 'Sign in'}</Link>
          <Link to="/cart" className="bag">
            Bag{count > 0 && <span className="bag-count">{count}</span>}
          </Link>
        </nav>
      </header>
      <main className="main">
        <Outlet />
      </main>
      <footer className="footer">
        <div>
          <strong>ENZI</strong>
          <p>Athleisure engineered for movement, made for everyday.</p>
        </div>
        <div>
          <strong>Help</strong>
          <p>
            Prepaid payments by UPI, cards, net banking and wallets. Cancel or change size until your order is
            packed.
          </p>
        </div>
        <div>
          <strong>Members</strong>
          <p>
            Join with your mobile number to earn points on every order. <Link to="/account">Join now</Link>
          </p>
        </div>
      </footer>
    </div>
  );
}
