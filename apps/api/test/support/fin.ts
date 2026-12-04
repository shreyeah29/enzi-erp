import { uuidv7 } from '@enzi/domain-kernel';
import { uniq, type Harness } from './harness.js';

type Auth = { auth: Record<string, string> };

/**
 * An approved supplier with an active bank account verified `verifiedHoursAgo` hours ago (default 48 h, outside the
 * 24 h payment lock). The verifier differs from the requester as SRC requires.
 */
export async function supplier(
  h: Harness,
  currency: string,
  users: { requester: string; verifier: string },
  opts: { verifiedHoursAgo?: number; type?: string; paymentTermId?: string | null } = {},
): Promise<{ id: string; code: string }> {
  const id = uuidv7();
  const code = uniq('SUP-');
  await h.db.query(
    `INSERT INTO src.supplier (id, supplier_code, legal_name, supplier_type, country_code, currency, payment_term_id, status)
     VALUES ($1,$2,$3,$4,'CN',$5,$6,'approved')`,
    [id, code, `Supplier ${code}`, opts.type ?? 'factory', currency, opts.paymentTermId ?? null],
  );
  await h.db.query(
    `INSERT INTO src.supplier_bank_account (id, supplier_id, bank_name, account_name, account_no_enc, account_no_last4, swift_bic,
       currency, status, requested_by, verified_by, verified_at)
     VALUES ($1,$2,'Bank of China','Factory Ltd','enc:test','6789','BKCHCNBJ',$3,'active',$4,$5, now() - make_interval(hours => $6))`,
    [uuidv7(), id, currency, users.requester, users.verifier, opts.verifiedHoursAgo ?? 48],
  );
  return { id, code };
}

/** Seed the STANDARD chart of accounts (and FIN number series) for an entity through the API. */
export async function seedChart(h: Harness, fc: Auth, legalEntityId: string) {
  const r = await h.http().post('/api/v1/admin/accounts/seed').set(fc.auth).send({ legalEntityId });
  if (r.status !== 201) throw new Error(`seed failed ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { accountsCreated: number; rulesCreated: number };
}

export async function account(h: Harness, legalEntityId: string, role: string): Promise<string> {
  const r = await h.db.query<{ id: string }>(
    `SELECT id FROM fin.account WHERE legal_entity_id = $1 AND system_role = $2`,
    [legalEntityId, role],
  );
  return r[0]!.id;
}

export async function rate(
  h: Harness,
  from: string,
  to: string,
  date: string,
  value: string,
  type = 'reference',
) {
  await h.db.query(
    `INSERT INTO org.fx_rate (id, from_currency, to_currency, rate_date, rate, rate_type, source)
     VALUES ($1,$2,$3,$4,$5,$6,'test') ON CONFLICT DO NOTHING`,
    [uuidv7(), from, to, date, value, type],
  );
}
