import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { styleCodeOfSku } from '../api/commerce.js';
import type { Order, OrderLine, SizeOption } from '../api/types.js';
import { ErrorNote, Loading } from '../components/ui.js';
import { date, label, money } from '../lib/format.js';
import { useStore } from '../state/store.js';
import { skuParts, Totals } from './CartPage.js';
import { isSoldOut } from './ProductPage.js';
import { SignIn } from './AccountPage.js';

/** Lines a customer may still change: not yet packed (AC-36). Mirrors the API's `CHANGEABLE` list. */
const CHANGEABLE: readonly string[] = ['confirmed', 'allocated', 'picked'];

/** Cancel and size change are offered only while the API allows them and the line is not packed (AC-36). */
export const canChange = (l: OrderLine) => CHANGEABLE.includes(l.status);

function Address({ o }: { o: Order }) {
  return (
    <address className="muted">
      {o.shipToName}
      <br />
      {o.shipToLine1}
      {o.shipToLine2 ? `, ${o.shipToLine2}` : ''}
      <br />
      {o.shipToCity} {o.shipToPostalCode}
    </address>
  );
}

/** Order confirmation after checkout: confirms the payment with the verify call (I1) until the gateway settles. */
export function ConfirmationPage() {
  const { orderNo } = useParams({ from: '/order/$orderNo' });
  const { api, signedIn, resuming } = useStore();
  const [checks, setChecks] = useState(0);
  const order = useQuery({
    queryKey: ['order-verify', orderNo, checks],
    enabled: signedIn,
    queryFn: () => api.verifyPayment(orderNo),
    staleTime: Infinity,
  });
  const qc = useQueryClient();

  if (!signedIn && resuming) return <Loading />;
  if (!signedIn)
    return (
      <section className="section narrow">
        <h1>Order {orderNo}</h1>
        <p className="muted">Sign in with your mobile number to see this order.</p>
        <SignIn />
      </section>
    );
  if (order.isPending) return <Loading what="Confirming your payment" />;
  const o = order.data;
  if (!o)
    return (
      <section className="section narrow">
        <ErrorNote error={order.error} />
      </section>
    );

  const paid = o.paymentStatus !== 'pending' && o.paymentStatus !== 'failed';
  return (
    <section className="section narrow">
      {paid ? (
        <div className="confirm">
          <span className="eyebrow">Thank you</span>
          <h1>Your order is confirmed</h1>
          <p>
            Order <strong>{o.orderNo}</strong>. We will send updates on WhatsApp or email as it ships.
          </p>
        </div>
      ) : o.paymentStatus === 'failed' || o.status === 'payment_failed' ? (
        <div className="confirm">
          <h1>Payment did not go through</h1>
          <p>Order {o.orderNo} was not paid. No money was taken. Please try checking out again.</p>
        </div>
      ) : (
        <div className="confirm">
          <span className="eyebrow">Almost there</span>
          <h1>Waiting for payment confirmation</h1>
          <p>
            Order <strong>{o.orderNo}</strong> is reserved for payment. Once our payment partner confirms,
            your order is confirmed and the stock is held for you.
          </p>
          <button
            type="button"
            className="btn btn-outline"
            onClick={() => {
              void qc.invalidateQueries({ queryKey: ['order', orderNo] });
              setChecks((n) => n + 1);
            }}
          >
            Check payment status
          </button>
        </div>
      )}
      <OrderLines order={o} actions={false} />
      <Totals items={o.itemsTotal} shipping={o.shippingCharge} total={o.orderTotal} />
      <h2>Delivering to</h2>
      <Address o={o} />
      <p>
        <Link to="/account/orders/$orderNo" params={{ orderNo: o.orderNo }}>
          Manage this order
        </Link>
      </p>
    </section>
  );
}

/** Size options for a line: same style colour, same price (the API's size-change rule). */
function SizePicker({
  line,
  onPick,
  onClose,
}: {
  line: OrderLine;
  onPick: (skuCode: string) => void;
  onClose: () => void;
}) {
  const { api } = useStore();
  const code = styleCodeOfSku(line.skuCode);
  const style = useQuery({ queryKey: ['style', code, 'size-change'], queryFn: () => api.style(code) });
  if (style.isPending) return <Loading what="Loading sizes" />;
  const colour = style.data?.colourways.find((c) => c.styleColourId === line.styleColourId);
  const options: SizeOption[] = (colour?.sizes ?? []).filter(
    (z) => z.skuId !== line.skuId && z.price !== null && Number(z.price) === Number(line.unitPrice),
  );
  return (
    <div className="size-change" role="group" aria-label="Choose a new size">
      <ErrorNote error={style.error} />
      {options.length === 0 && !style.error && <p className="muted">No other size at this price.</p>}
      <div className="sizes">
        {options.map((z) => (
          <button
            key={z.skuId}
            type="button"
            className="size"
            disabled={isSoldOut(z)}
            onClick={() => onPick(z.skuCode)}
          >
            {z.sizeCode}
            {isSoldOut(z) && <small>Sold out</small>}
          </button>
        ))}
      </div>
      <button type="button" className="link" onClick={onClose}>
        Keep current size
      </button>
    </div>
  );
}

/** Lines with per-line status; with `actions`, cancel and change size while the line is not yet packed (AC-36). */
export function OrderLines({
  order,
  actions,
  onChanged,
}: {
  order: Order;
  actions: boolean;
  onChanged?: (o: Order) => void;
}) {
  const { api } = useStore();
  const [picking, setPicking] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  const run = async (lineId: string, fn: () => Promise<Order>) => {
    setBusy(lineId);
    setError(null);
    try {
      onChanged?.(await fn());
      setPicking(null);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <ErrorNote error={error} />
      <ul className="lines">
        {order.lines.map((l) => {
          const p = skuParts(l.skuCode);
          const allowed = actions && canChange(l);
          return (
            <li key={l.id} className="line line-order" data-testid={`line-${l.lineNo}`}>
              <div>
                <span className="line-title">{p.style}</span>
                <div className="muted">
                  Colour {p.colour} · Size {p.size} · Qty {l.qty}
                </div>
                <span className={`status status-${l.status}`}>{label(l.status)}</span>
                {allowed && l.canCancel && l.canChangeSize && picking !== l.id && (
                  <div className="line-actions">
                    <button
                      type="button"
                      className="link"
                      disabled={busy === l.id}
                      onClick={() => setPicking(l.id)}
                    >
                      Change size
                    </button>
                    <button
                      type="button"
                      className="link danger"
                      disabled={busy === l.id}
                      onClick={() => {
                        if (window.confirm('Cancel this item? The refund follows our refund policy.'))
                          void run(l.id, async () => (await api.cancelLine(order.orderNo, l.id)).order);
                      }}
                    >
                      Cancel item
                    </button>
                  </div>
                )}
                {allowed && picking === l.id && (
                  <SizePicker
                    line={l}
                    onClose={() => setPicking(null)}
                    onPick={(skuCode) => void run(l.id, () => api.changeSize(order.orderNo, l.id, skuCode))}
                  />
                )}
              </div>
              <div className="line-total">{money(l.lineTotal)}</div>
            </li>
          );
        })}
      </ul>
    </>
  );
}

/** UI-30 My orders: one order with per-line status, change size or cancel until packed, tracking. */
export function OrderDetailPage() {
  const { orderNo } = useParams({ from: '/account/orders/$orderNo' });
  const { api, signedIn, resuming } = useStore();
  const qc = useQueryClient();
  const order = useQuery({
    queryKey: ['order', orderNo],
    enabled: signedIn,
    queryFn: () => api.myOrder(orderNo),
  });
  if (!signedIn && resuming) return <Loading />;
  if (!signedIn)
    return (
      <section className="section narrow">
        <SignIn />
      </section>
    );
  if (order.isPending) return <Loading />;
  const o = order.data;
  if (!o)
    return (
      <section className="section narrow">
        <ErrorNote error={order.error} />
      </section>
    );
  return (
    <section className="section narrow">
      <p>
        <Link to="/account">← My account</Link>
      </p>
      <div className="section-head">
        <h1>Order {o.orderNo}</h1>
        <span className="status">{label(o.status)}</span>
      </div>
      {o.placedAt && <p className="muted">Placed {date(o.placedAt)}</p>}
      <p className="muted small">You can change the size of an item or cancel it until it is packed.</p>
      <OrderLines
        order={o}
        actions
        onChanged={(next) => {
          qc.setQueryData(['order', orderNo], next);
          void qc.invalidateQueries({ queryKey: ['my-orders'] });
        }}
      />
      <Totals items={o.itemsTotal} shipping={o.shippingCharge} total={o.orderTotal} />
      {o.fulfilments.length > 0 && (
        <>
          <h2>Shipments</h2>
          <ul className="plain">
            {o.fulfilments.map((f) => (
              <li key={f.id}>
                {label(f.status)}
                {f.awbNo ? ` · AWB ${f.awbNo}` : ''}
                {f.courierCode ? ` · ${f.courierCode}` : ''}
                {f.trackingUrl && (
                  <>
                    {' · '}
                    <a href={f.trackingUrl} target="_blank" rel="noreferrer">
                      Track
                    </a>
                  </>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {o.cancellations.length > 0 && (
        <>
          <h2>Refunds</h2>
          <ul className="plain">
            {o.cancellations.map((c) => (
              <li key={c.id}>
                {money(c.refundAmount)} to {label(c.refundMethod ?? 'original payment')} ·{' '}
                {label(c.refundStatus)}
              </li>
            ))}
          </ul>
        </>
      )}
      <h2>Delivering to</h2>
      <Address o={o} />
    </section>
  );
}
