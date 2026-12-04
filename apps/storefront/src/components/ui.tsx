import { Link } from '@tanstack/react-router';
import { type FormEvent, type ReactNode, useState } from 'react';
import { errorMessage } from '../api/client.js';
import type { OtpChallenge, StyleView } from '../api/types.js';
import { categoryName, money, swatch } from '../lib/format.js';

export function Price({ price, mrp }: { price: string | null; mrp?: string | null }) {
  if (price === null) return <span className="price muted">Price on request</span>;
  const discounted = mrp && Number(mrp) > Number(price);
  return (
    <span className="price">
      {money(price)}
      {discounted && <s className="mrp">{money(mrp)}</s>}
    </span>
  );
}

export function ErrorNote({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <p className="error" role="alert">
      {errorMessage(error)}
    </p>
  );
}

export function Loading({ what = 'Loading' }: { what?: string }) {
  return (
    <p className="loading" aria-live="polite">
      {what}…
    </p>
  );
}

/** Placeholder product visual in the colourway's tone (the Commerce API does not serve images yet). */
export function ProductVisual({ name, colour, large }: { name: string; colour: string; large?: boolean }) {
  return (
    <div className={large ? 'visual visual-lg' : 'visual'} style={{ background: swatch(colour) }} aria-hidden>
      <span>{name}</span>
    </div>
  );
}

/** Lowest price over in-stock sizes, or over all sizes when everything is sold out. */
function fromPrice(s: StyleView): string | null {
  const all = s.colourways.flatMap((c) => c.sizes).filter((z) => z.price !== null);
  const pool = all.some((z) => z.inStock) ? all.filter((z) => z.inStock) : all;
  if (!pool.length) return null;
  return pool.reduce((m, z) => (Number(z.price) < Number(m) ? z.price! : m), pool[0]!.price!);
}

export function ProductCard({ style }: { style: StyleView }) {
  const first = style.colourways[0];
  const soldOut = !style.colourways.some((c) => c.sizes.some((z) => z.inStock));
  return (
    <Link to="/p/$code" params={{ code: style.styleCode }} className="card">
      <ProductVisual name={style.name} colour={first?.colourName ?? ''} />
      <div className="card-body">
        <span className="eyebrow">{categoryName(style.category)}</span>
        <h3>{style.name}</h3>
        <div className="card-meta">
          <Price price={fromPrice(style)} />
          {soldOut && <span className="badge badge-muted">Sold out</span>}
        </div>
        <div className="dots" aria-label={`${style.colourways.length} colours`}>
          {style.colourways.map((c) => (
            <span key={c.styleColourId} className="dot" style={{ background: swatch(c.colourName) }} />
          ))}
        </div>
      </div>
    </Link>
  );
}

export interface OtpResult {
  phone: string;
  challengeId: string;
  code: string;
}

/**
 * Phone + OTP entry (spec §6.8): the phone gets a six-digit code; `onCode` receives phone, challenge and code. The
 * caller decides how the code is verified (sign-in, guest checkout, membership enrolment).
 */
export function OtpForm({
  request,
  onCode,
  submitLabel,
  fixedPhone,
  children,
}: {
  request: (phone: string) => Promise<OtpChallenge>;
  onCode: (r: OtpResult) => Promise<void> | void;
  submitLabel: string;
  /** The signed-in customer's own number: shown read-only. */
  fixedPhone?: string;
  children?: ReactNode;
}) {
  const [phone, setPhone] = useState(fixedPhone ?? '');
  const [challenge, setChallenge] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const send = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const c = await request(phone.trim());
      setChallenge(c.challengeId);
    });
  };
  const confirm = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await onCode({ phone: phone.trim(), challengeId: challenge!, code: code.trim() });
    });
  };

  if (!challenge)
    return (
      <form className="stack" onSubmit={send}>
        <label className="field">
          <span>Mobile number</span>
          <input
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            placeholder="98765 43210"
            value={phone}
            onChange={(e) => setPhone(e.target.value.replace(/\s/g, ''))}
            readOnly={!!fixedPhone}
            required
          />
        </label>
        <ErrorNote error={error} />
        <button className="btn" type="submit" disabled={busy || phone.trim().length < 10}>
          {busy ? 'Sending…' : 'Send code'}
        </button>
      </form>
    );
  return (
    <form className="stack" onSubmit={confirm}>
      <p className="muted">
        We sent a 6-digit code to {phone}.{' '}
        <button type="button" className="link" onClick={() => setChallenge(null)}>
          {fixedPhone ? 'Send again' : 'Change number'}
        </button>
      </p>
      <label className="field">
        <span>Verification code</span>
        <input
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="\d{6}"
          maxLength={6}
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
          required
        />
      </label>
      {children}
      <ErrorNote error={error} />
      <button className="btn" type="submit" disabled={busy || code.length !== 6}>
        {busy ? 'Please wait…' : submitLabel}
      </button>
    </form>
  );
}
