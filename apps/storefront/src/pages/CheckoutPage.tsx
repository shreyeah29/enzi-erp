import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { type FormEvent, useState } from 'react';
import { isApiError } from '../api/client.js';
import { gatewayStep, METHOD_LABELS, PREPAID_METHODS } from '../api/commerce.js';
import type { Address, Consent } from '../api/types.js';
import { ErrorNote, Loading, OtpForm, type OtpResult } from '../components/ui.js';
import { STATES } from '../lib/format.js';
import { useCart, useStore } from '../state/store.js';
import { Totals } from './CartPage.js';

/** Leaving the site for the gateway's hosted checkout. A seam so tests can observe it. */
export const browser = {
  assign(url: string) {
    window.location.assign(url);
  },
};

/** Marketing consent captured at checkout, per channel (DPDP: explicit, unticked by default). */
function consentsFrom(c: { whatsapp: boolean; email: boolean }): Consent[] {
  return [
    { channel: 'whatsapp', purpose: 'marketing', granted: c.whatsapp },
    { channel: 'email', purpose: 'marketing', granted: c.email },
  ];
}

/**
 * UI-29 Checkout (spec §6.8 W8): phone + OTP for a guest, shipping address, prepaid payment through the gateway's
 * hosted checkout. There is no cash-on-delivery option (AC-39).
 */
export function CheckoutPage() {
  const { api, signedIn, signIn, cartToken, setCartToken } = useStore();
  const cart = useCart();
  const navigate = useNavigate();
  const methods = useQuery({ queryKey: ['payment-methods'], queryFn: () => api.paymentMethods() });
  const [guest, setGuest] = useState<OtpResult | null>(null);
  const [firstName, setFirstName] = useState('');
  const [email, setEmail] = useState('');
  const [optIn, setOptIn] = useState({ whatsapp: false, email: false });
  const [address, setAddress] = useState<Address>({
    name: '',
    line1: '',
    line2: '',
    city: '',
    stateCode: '',
    postalCode: '',
  });
  const [method, setMethod] = useState<string>('');
  const [terms, setTerms] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  if (cartToken && cart.isPending) return <Loading />;
  const c = cart.data;
  if (!c || c.lines.length === 0)
    return (
      <section className="section narrow center">
        <h1>Your bag is empty</h1>
        <Link to="/shop/$category" params={{ category: 'all' }} className="btn">
          Start shopping
        </Link>
      </section>
    );

  // Only prepaid methods are ever offered, whatever the API lists (AC-39).
  const offered = (methods.data?.methods ?? []).filter((m) =>
    (PREPAID_METHODS as readonly string[]).includes(m),
  );
  const identified = signedIn || !!guest;
  const set = (k: keyof Address) => (e: { target: { value: string } }) =>
    setAddress((a) => ({ ...a, [k]: e.target.value }));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!identified || !method || !terms) return;
    setBusy(true);
    setError(null);
    try {
      const shipTo: Address = { ...address, line2: address.line2 || undefined };
      const r = await api.checkout({
        cartToken: c.cartToken,
        shipTo,
        paymentMethod: method,
        email: email || undefined,
        guest:
          !signedIn && guest
            ? {
                ...guest,
                firstName: firstName || undefined,
                email: email || undefined,
                consents: consentsFrom(optIn),
              }
            : undefined,
      });
      signIn({ customerToken: r.customerToken, expiresIn: r.expiresIn });
      setCartToken(null);
      const step = gatewayStep(r.payment.checkoutParams, r.order.paymentStatus);
      if (step.kind === 'redirect') browser.assign(step.url);
      else await navigate({ to: '/order/$orderNo', params: { orderNo: r.order.orderNo } });
    } catch (err) {
      if (isApiError(err) && err.code === 'CRM_OTP_INVALID') setGuest(null);
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="section checkout-grid">
      <div className="stack-lg">
        <h1>Checkout</h1>

        <section className="panel" aria-labelledby="contact-h">
          <h2 id="contact-h">1. Contact</h2>
          {signedIn ? (
            <p className="muted">You are signed in. Order updates go to your registered mobile number.</p>
          ) : guest ? (
            <p className="muted">
              Mobile {guest.phone} ready to verify.{' '}
              <button type="button" className="link" onClick={() => setGuest(null)}>
                Change
              </button>
            </p>
          ) : (
            <>
              <p className="muted">
                Check out as a guest with your mobile number. We create your ENZI account for you.
              </p>
              <OtpForm
                request={(phone) => api.requestOtp(phone, 'guest_checkout')}
                onCode={(r) => setGuest(r)}
                submitLabel="Continue"
              />
              <p className="small">
                Have an account? <Link to="/account">Sign in</Link>
              </p>
            </>
          )}
          {!signedIn && (
            <div className="row">
              <label className="field">
                <span>First name</span>
                <input
                  value={firstName}
                  onChange={(e) => setFirstName(e.target.value)}
                  autoComplete="given-name"
                />
              </label>
              <label className="field">
                <span>Email (optional)</span>
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  autoComplete="email"
                />
              </label>
            </div>
          )}
          {!signedIn && (
            <div className="checks">
              <label className="check">
                <input
                  type="checkbox"
                  checked={optIn.whatsapp}
                  onChange={(e) => setOptIn((o) => ({ ...o, whatsapp: e.target.checked }))}
                />
                Send me new drops and offers on WhatsApp
              </label>
              <label className="check">
                <input
                  type="checkbox"
                  checked={optIn.email}
                  onChange={(e) => setOptIn((o) => ({ ...o, email: e.target.checked }))}
                />
                Send me new drops and offers by email
              </label>
            </div>
          )}
        </section>

        <form className="stack-lg" onSubmit={(e) => void submit(e)}>
          <section className="panel" aria-labelledby="address-h">
            <h2 id="address-h">2. Delivery address</h2>
            <label className="field">
              <span>Full name</span>
              <input value={address.name} onChange={set('name')} autoComplete="name" required />
            </label>
            <label className="field">
              <span>Address line 1</span>
              <input value={address.line1} onChange={set('line1')} autoComplete="address-line1" required />
            </label>
            <label className="field">
              <span>Address line 2 (optional)</span>
              <input value={address.line2} onChange={set('line2')} autoComplete="address-line2" />
            </label>
            <div className="row">
              <label className="field">
                <span>City</span>
                <input value={address.city} onChange={set('city')} autoComplete="address-level2" required />
              </label>
              <label className="field">
                <span>Pin code</span>
                <input
                  value={address.postalCode}
                  onChange={set('postalCode')}
                  inputMode="numeric"
                  pattern="[1-9][0-9]{5}"
                  maxLength={6}
                  autoComplete="postal-code"
                  required
                />
              </label>
            </div>
            <label className="field">
              <span>State</span>
              <select value={address.stateCode} onChange={set('stateCode')} required>
                <option value="">Select state</option>
                {STATES.map(([code, name]) => (
                  <option key={code} value={code}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          </section>

          <section className="panel" aria-labelledby="payment-h">
            <h2 id="payment-h">3. Payment</h2>
            <p className="muted small">
              All orders are prepaid. You complete payment securely on our payment partner&apos;s page.
            </p>
            {methods.isPending ? (
              <Loading what="Loading payment options" />
            ) : (
              <div className="methods" role="radiogroup" aria-label="Payment method">
                {offered.map((m) => (
                  <label key={m} className={method === m ? 'method selected' : 'method'}>
                    <input
                      type="radio"
                      name="method"
                      value={m}
                      checked={method === m}
                      onChange={() => setMethod(m)}
                    />
                    {METHOD_LABELS[m] ?? m}
                  </label>
                ))}
              </div>
            )}
            <ErrorNote error={methods.error} />
          </section>

          <label className="check">
            <input type="checkbox" checked={terms} onChange={(e) => setTerms(e.target.checked)} required />I
            agree to the terms of sale, shipping and returns policy.
          </label>
          <ErrorNote error={error} />
          <button className="btn btn-block" type="submit" disabled={busy || !identified || !method || !terms}>
            {busy ? 'Placing order…' : 'Place order and pay'}
          </button>
        </form>
      </div>
      <aside className="summary">
        <h2>Order summary</h2>
        <p className="muted">
          {c.lines.reduce((n, l) => n + l.qty, 0)} items{c.memberPriced ? ' · member prices' : ''}
        </p>
        <Totals items={c.itemsTotal} shipping={c.shippingCharge} total={c.total} />
      </aside>
    </section>
  );
}
