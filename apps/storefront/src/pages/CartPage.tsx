import { useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { styleCodeOfSku } from '../api/commerce.js';
import type { CartLine } from '../api/types.js';
import { ErrorNote, Loading } from '../components/ui.js';
import { money } from '../lib/format.js';
import { useCart, useStore } from '../state/store.js';

/** `ENZ-M-TEE-014-BLK-L` → colour `BLK`, size `L`. */
export function skuParts(skuCode: string) {
  const parts = skuCode.split('-');
  return { style: styleCodeOfSku(skuCode), colour: parts.at(-2) ?? '', size: parts.at(-1) ?? '' };
}

export function Totals({ items, shipping, total }: { items: string; shipping: string; total: string }) {
  return (
    <dl className="totals">
      <div>
        <dt>Subtotal</dt>
        <dd>{money(items)}</dd>
      </div>
      <div>
        <dt>Shipping</dt>
        <dd>{Number(shipping) === 0 ? 'Free' : money(shipping)}</dd>
      </div>
      <div className="grand">
        <dt>Total (incl. GST)</dt>
        <dd>{money(total)}</dd>
      </div>
    </dl>
  );
}

export function CartPage() {
  const { api, cartToken } = useStore();
  const cart = useCart();
  const qc = useQueryClient();
  const [error, setError] = useState<unknown>(null);

  const setQty = async (l: CartLine, qty: number) => {
    setError(null);
    try {
      const c = await api.setCartLine(cartToken!, l.skuId, qty);
      qc.setQueryData(['cart', cartToken], c);
    } catch (e) {
      setError(e);
    }
  };

  if (cartToken && cart.isPending) return <Loading what="Loading your bag" />;
  const c = cart.data;
  if (!c || c.lines.length === 0)
    return (
      <section className="section narrow center">
        <h1>Your bag is empty</h1>
        <p className="muted">Find something you will live in.</p>
        <Link to="/shop/$category" params={{ category: 'all' }} className="btn">
          Start shopping
        </Link>
      </section>
    );

  return (
    <section className="section checkout-grid">
      <div>
        <h1>Your bag</h1>
        <ErrorNote error={error ?? cart.error} />
        <ul className="lines">
          {c.lines.map((l) => {
            const p = skuParts(l.skuCode);
            return (
              <li key={l.skuId} className="line">
                <div>
                  <Link to="/p/$code" params={{ code: p.style }} className="line-title">
                    {p.style}
                  </Link>
                  <div className="muted">
                    Colour {p.colour} · Size {p.size}
                  </div>
                  {!l.inStock && (
                    <div className="error">Only {l.available} available. Reduce the quantity.</div>
                  )}
                </div>
                <div className="qty" aria-label={`Quantity of ${l.skuCode}`}>
                  <button type="button" aria-label="Decrease" onClick={() => void setQty(l, l.qty - 1)}>
                    −
                  </button>
                  <span>{l.qty}</span>
                  <button
                    type="button"
                    aria-label="Increase"
                    disabled={l.qty >= 20 || l.qty >= l.available}
                    onClick={() => void setQty(l, l.qty + 1)}
                  >
                    +
                  </button>
                </div>
                <div className="line-total">{money(l.lineTotal)}</div>
              </li>
            );
          })}
        </ul>
      </div>
      <aside className="summary">
        <h2>Summary</h2>
        <Totals items={c.itemsTotal} shipping={c.shippingCharge} total={c.total} />
        <Link
          to="/checkout"
          className="btn btn-block"
          disabled={c.lines.some((l) => !l.inStock)}
          aria-disabled={c.lines.some((l) => !l.inStock)}
        >
          Checkout
        </Link>
        <p className="muted small">Prepaid only: UPI, cards, net banking and wallets.</p>
      </aside>
    </section>
  );
}
