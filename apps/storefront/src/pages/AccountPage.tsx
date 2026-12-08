import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import type { Consent, Me } from '../api/types.js';
import { ErrorNote, Loading, OtpForm } from '../components/ui.js';
import { date, label, money } from '../lib/format.js';
import { useStore } from '../state/store.js';

/** Sign in with phone + OTP (`customer_login`); the account is created on first sign-in (DQ 7.11). */
export function SignIn() {
  const { api, signIn } = useStore();
  return (
    <div className="panel">
      <h2>Sign in</h2>
      <p className="muted">Use your mobile number. New to ENZI? We create your account as you sign in.</p>
      <OtpForm
        request={(phone) => api.requestOtp(phone, 'customer_login')}
        onCode={async (r) => signIn(await api.verifyOtp(r))}
        submitLabel="Sign in"
      />
    </div>
  );
}

function Orders() {
  const { api } = useStore();
  const orders = useQuery({ queryKey: ['my-orders'], queryFn: () => api.myOrders() });
  if (orders.isPending) return <Loading what="Loading your orders" />;
  return (
    <>
      <ErrorNote error={orders.error} />
      {orders.data?.length === 0 && (
        <p className="muted">
          No orders yet.{' '}
          <Link to="/shop/$category" params={{ category: 'all' }}>
            Start shopping
          </Link>
        </p>
      )}
      <ul className="orders">
        {(orders.data ?? []).map((o) => (
          <li key={o.id}>
            <Link to="/account/orders/$orderNo" params={{ orderNo: o.orderNo }} className="order-row">
              <span>
                <strong>{o.orderNo}</strong>
                <span className="muted"> · {date(o.placedAt)}</span>
              </span>
              <span className="status">{label(o.status)}</span>
              <span>{money(o.orderTotal)}</span>
            </Link>
          </li>
        ))}
      </ul>
    </>
  );
}

/** Membership enrolment by phone + OTP (AC-41) and the points summary. */
function Membership({ me }: { me: Me }) {
  const { api } = useStore();
  const qc = useQueryClient();
  const [joining, setJoining] = useState(false);
  const m = me.membership?.membership ?? null;
  const pts = me.membership?.points ?? null;

  if (m)
    return (
      <div className="member-card">
        <div>
          <span className="eyebrow">{m.isFoundingMember ? 'Founding member' : 'Member'}</span>
          <h3>{m.tierName}</h3>
          <p className="muted">
            No. {m.memberNo} · since {date(m.joinedAt)}
          </p>
        </div>
        <div className="points">
          <span className="points-value">{pts?.points ?? 0}</span>
          <span className="muted">points</span>
          {pts && Number(pts.redeemValuePerPoint) > 0 && (
            <span className="small muted">
              Worth {money(pts.points * Number(pts.redeemValuePerPoint))} in store
            </span>
          )}
        </div>
        {pts && pts.expiringSoon.length > 0 && (
          <ul className="plain small">
            {pts.expiringSoon.map((e) => (
              <li key={e.expiresAt}>
                {e.points} points expire on {date(e.expiresAt)}
              </li>
            ))}
          </ul>
        )}
      </div>
    );

  return (
    <div className="panel">
      <h3>Join ENZI Membership</h3>
      <p className="muted">
        Earn points on every order, get member prices and early access to drops. Free to join.
      </p>
      {joining ? (
        <OtpForm
          fixedPhone={me.customer.phone ?? undefined}
          request={(phone) => api.membershipOtp(phone)}
          onCode={async (r) => {
            await api.enrol({ ...r, firstName: me.customer.firstName ?? undefined });
            await qc.invalidateQueries({ queryKey: ['me'] });
            await qc.invalidateQueries({ queryKey: ['styles'] });
          }}
          submitLabel="Join now"
        />
      ) : (
        <button type="button" className="btn" onClick={() => setJoining(true)}>
          Become a member
        </button>
      )}
    </div>
  );
}

const CHANNELS: { channel: Consent['channel']; name: string }[] = [
  { channel: 'whatsapp', name: 'WhatsApp' },
  { channel: 'email', name: 'Email' },
  { channel: 'sms', name: 'SMS' },
];
const PURPOSES: { purpose: Consent['purpose']; name: string }[] = [
  { purpose: 'transactional', name: 'Order updates' },
  { purpose: 'marketing', name: 'Offers and new drops' },
];

const key = (c: Pick<Consent, 'channel' | 'purpose'>) => `${c.channel}:${c.purpose}`;

/**
 * Consent per channel and purpose (DPDP, AC-42). A change is confirmed with a code sent to the customer's phone and
 * recorded through the sign-in verify call, which records consents for an existing customer.
 * [ASM] §8.2 lists `/me/consents`; the API does not serve it yet, so this uses `/auth/otp/verify` with `consents`.
 */
function Preferences({ me }: { me: Me }) {
  const { api, signIn } = useStore();
  const qc = useQueryClient();
  const current = new Map(me.consents.map((c) => [key(c), c.granted]));
  const [draft, setDraft] = useState<Map<string, boolean>>(() => new Map(current));
  const [confirming, setConfirming] = useState(false);
  const [saved, setSaved] = useState(false);

  const changes: Consent[] = [];
  for (const { channel } of CHANNELS)
    for (const { purpose } of PURPOSES) {
      const k = key({ channel, purpose });
      const v = draft.get(k) ?? false;
      if (v !== (current.get(k) ?? false)) changes.push({ channel, purpose, granted: v });
    }

  return (
    <div className="panel">
      <table className="consents">
        <thead>
          <tr>
            <th scope="col">Channel</th>
            {PURPOSES.map((p) => (
              <th key={p.purpose} scope="col">
                {p.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {CHANNELS.map((c) => (
            <tr key={c.channel}>
              <th scope="row">{c.name}</th>
              {PURPOSES.map((p) => {
                const k = key({ channel: c.channel, purpose: p.purpose });
                return (
                  <td key={k}>
                    <label className="toggle">
                      <input
                        type="checkbox"
                        role="switch"
                        aria-label={`${p.name} on ${c.name}`}
                        checked={draft.get(k) ?? false}
                        onChange={(e) => {
                          setSaved(false);
                          setDraft((d) => new Map(d).set(k, e.target.checked));
                        }}
                      />
                      <span aria-hidden />
                    </label>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {saved && (
        <p className="success" role="status">
          Your preferences are saved.
        </p>
      )}
      {changes.length > 0 &&
        (confirming ? (
          <OtpForm
            fixedPhone={me.customer.phone ?? undefined}
            request={(phone) => api.requestOtp(phone, 'customer_login')}
            onCode={async (r) => {
              signIn(await api.verifyOtp({ ...r, consents: changes }));
              await qc.invalidateQueries({ queryKey: ['me'] });
              setConfirming(false);
              setSaved(true);
            }}
            submitLabel="Confirm changes"
          />
        ) : (
          <button type="button" className="btn" onClick={() => setConfirming(true)}>
            Save preferences
          </button>
        ))}
    </div>
  );
}

/** Account (spec §12.2 ENZI Commerce): orders, membership and points, preferences. */
export function AccountPage() {
  const { api, signedIn, resuming, signOut } = useStore();
  const me = useQuery({ queryKey: ['me'], enabled: signedIn, queryFn: () => api.me() });

  if (!signedIn && resuming) return <Loading />;
  if (!signedIn)
    return (
      <section className="section narrow">
        <h1>My account</h1>
        <SignIn />
      </section>
    );
  if (me.isPending) return <Loading />;
  if (!me.data)
    return (
      <section className="section narrow">
        <ErrorNote error={me.error} />
      </section>
    );
  const name = me.data.customer.firstName;
  return (
    <section className="section narrow stack-lg">
      <div className="section-head">
        <h1>{name ? `Hi, ${name}` : 'My account'}</h1>
        <button type="button" className="link" onClick={signOut}>
          Sign out
        </button>
      </div>
      <section aria-labelledby="orders-h">
        <h2 id="orders-h">Orders</h2>
        <Orders />
      </section>
      <section aria-labelledby="member-h">
        <h2 id="member-h">Membership and points</h2>
        <Membership me={me.data} />
      </section>
      <section aria-labelledby="prefs-h">
        <h2 id="prefs-h">Communication preferences</h2>
        <Preferences me={me.data} />
      </section>
    </section>
  );
}
