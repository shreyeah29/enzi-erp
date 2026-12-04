import { Inject, Injectable } from '@nestjs/common';
import { Decimal, uuidv7 } from '@enzi/domain-kernel';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, toApi, toApiAll } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';

export interface CreditSource {
  type: string;
  id: string;
}

interface AccountRow {
  id: string;
  customer_id: string;
  balance: string;
  currency: string;
}
export interface EntryRow {
  id: string;
  account_id: string;
  entry_type: 'issue' | 'redeem' | 'expire' | 'reverse' | 'manual_adjust';
  amount: string;
  source_type: string;
  source_id: string;
  reversal_of_entry_id: string | null;
  expires_on: string | null;
  balance_after: string;
}

export const ACCOUNT_SUBJECT = 'rtn.store_credit_account';
/** Business date in India (YYYY-MM-DD, IST). */
const IST_DATE = (d: Date = new Date()) => new Date(d.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);

/**
 * Store credit (spec §4.13 b, §5.16, DQ 9.6): one account per customer and an append-only ledger whose sum is the
 * balance (the account row keeps the projection in the same transaction). Issues come from returns, OMS cancellation
 * refunds and exchange differences, idempotent per source document. It is also the POS `STORE_CREDIT_PORT`
 * (`available`, `balance`, `redeem`, `reverse`): debits run inside the POS completion transaction.
 */
@Injectable()
export class StoreCreditService {
  /** POS StoreCreditPort: store credit can be used. */
  readonly available = true;

  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
  ) {}

  async setting<T>(key: string, fallback: T): Promise<T> {
    const r = await this.db.one<{ value: T }>(`SELECT value FROM rtn.setting WHERE key = $1`, [key]);
    return r ? r.value : fallback;
  }

  /** The customer's account, locked; created on first use. */
  private async account(customerId: string): Promise<AccountRow> {
    const q = `SELECT * FROM rtn.store_credit_account WHERE customer_id = $1 FOR UPDATE`;
    let a = await this.db.one<AccountRow>(q, [customerId]);
    if (!a) {
      const uid = RequestContext.userId();
      await this.db.query(
        `INSERT INTO rtn.store_credit_account (id, customer_id, created_by, updated_by) VALUES ($1, $2, $3, $3)
         ON CONFLICT (customer_id) DO NOTHING`,
        [uuidv7(), customerId, uid],
      );
      a = await this.db.one<AccountRow>(q, [customerId]);
    }
    return a!;
  }

  /** Append an entry and move the balance projection; the balance never goes below zero. */
  private async post(
    a: AccountRow,
    v: {
      entryType: EntryRow['entry_type'];
      amount: Decimal;
      source: CreditSource;
      reversalOf?: string;
      expiresOn?: string | null;
      note?: string;
    },
  ): Promise<EntryRow> {
    const after = Decimal.of(a.balance).add(v.amount);
    if (after.isNegative())
      throw AppError.rule('RTN_STORE_CREDIT_INSUFFICIENT', 'Not enough store credit', {
        balance: Decimal.of(a.balance).toFixed(2),
      });
    const e = await insertRow<EntryRow>(
      this.db,
      'rtn.store_credit_entry',
      {
        accountId: a.id,
        entryType: v.entryType,
        amount: v.amount.toFixed(4),
        sourceType: v.source.type,
        sourceId: v.source.id,
        reversalOfEntryId: v.reversalOf,
        expiresOn: v.expiresOn ?? null,
        balanceAfter: after.toFixed(4),
        note: v.note,
        createdBy: RequestContext.userId(),
      },
      { standard: false },
    );
    await this.db.query(
      `UPDATE rtn.store_credit_account SET balance = $2, updated_at = now(), updated_by = $3, row_version = row_version + 1
       WHERE id = $1`,
      [a.id, after.toFixed(4), RequestContext.userId()],
    );
    a.balance = after.toFixed(4);
    await this.audit.record({
      action: 'create',
      subjectType: ACCOUNT_SUBJECT,
      subjectId: a.id,
      after: { entryId: e.id, entryType: v.entryType, amount: v.amount.toFixed(2), source: v.source },
    });
    return e;
  }

  // ---------- POS StoreCreditPort ----------

  /** Spendable balance (INR, 2 dp). */
  async balance(customerId: string): Promise<string> {
    const a = await this.db.one<{ balance: string }>(
      `SELECT balance FROM rtn.store_credit_account WHERE customer_id = $1`,
      [customerId],
    );
    return Decimal.of(a?.balance ?? 0).toFixed(2);
  }

  /**
   * Debit for a sale (POS tender) inside the caller's transaction. Each call is one debit: a sale may carry several
   * store-credit tenders, and the POS completion transaction (with its Idempotency-Key) makes the whole sale
   * exactly-once, so a retried completion never debits twice.
   */
  async redeem(customerId: string, amount: string, source: CreditSource): Promise<{ entryId: string }> {
    return this.db.tx(async () => {
      const amt = Decimal.of(amount);
      if (!amt.gt(0)) throw AppError.rule('RTN_AMOUNT_POSITIVE', 'The amount must be positive');
      const a = await this.account(customerId);
      const e = await this.post(a, { entryType: 'redeem', amount: amt.neg(), source });
      await this.outbox.publish('rtn.store_credit.redeemed', ACCOUNT_SUBJECT, a.id, {
        customerId,
        accountId: a.id,
        entryId: e.id,
        amount: amt.toFixed(2),
        currency: a.currency,
        sourceType: source.type,
        sourceId: source.id,
        balance: Decimal.of(a.balance).toFixed(2),
      });
      return { entryId: e.id };
    });
  }

  /** Put a redeem back (POS void). Idempotent per redeem entry. */
  async reverse(entryId: string, source: CreditSource): Promise<void> {
    await this.db.tx(async () => {
      const e = await this.db.one<EntryRow>(`SELECT * FROM rtn.store_credit_entry WHERE id = $1`, [entryId]);
      if (!e) throw AppError.notFound('Store credit entry', entryId);
      if (e.entry_type !== 'redeem')
        throw AppError.rule('RTN_NOT_A_REDEEM', 'Only a store-credit redemption can be reversed');
      const acc = await this.db.one<AccountRow>(
        `SELECT * FROM rtn.store_credit_account WHERE id = $1 FOR UPDATE`,
        [e.account_id],
      );
      if (
        await this.db.one(`SELECT 1 FROM rtn.store_credit_entry WHERE reversal_of_entry_id = $1`, [entryId])
      )
        return;
      const amt = Decimal.of(e.amount).neg();
      const r = await this.post(acc!, { entryType: 'reverse', amount: amt, source, reversalOf: e.id });
      await this.outbox.publish('rtn.store_credit.reversed', ACCOUNT_SUBJECT, acc!.id, {
        customerId: acc!.customer_id,
        accountId: acc!.id,
        entryId: r.id,
        reversalOfEntryId: e.id,
        amount: amt.toFixed(2),
        sourceType: source.type,
        sourceId: source.id,
      });
    });
  }

  // ---------- issue and expiry ----------

  /**
   * Credit the customer (refund as store credit, DQ 9.6). Idempotent per source document: a repeated event or call
   * returns the first entry. Validity per OD-42 (default: no expiry).
   */
  async issue(customerId: string, amount: string, source: CreditSource, note?: string) {
    return this.db.tx(async () => {
      const amt = Decimal.of(amount).round(2);
      if (!amt.gt(0)) return null;
      const a = await this.account(customerId);
      const dup = await this.db.one<EntryRow>(
        `SELECT * FROM rtn.store_credit_entry WHERE account_id = $1 AND entry_type = 'issue' AND source_type = $2
           AND source_id = $3`,
        [a.id, source.type, source.id],
      );
      if (dup)
        return {
          entry: toApi<{ id: string }>(dup),
          duplicate: true,
          balance: Decimal.of(a.balance).toFixed(2),
        };
      // [ASM OD-42] No expiry at launch; a validity in days can be configured.
      const days = await this.setting<number | null>('store_credit_validity_days', null);
      const expiresOn =
        typeof days === 'number' && days > 0 ? IST_DATE(new Date(Date.now() + days * 86_400_000)) : null;
      const e = await this.post(a, { entryType: 'issue', amount: amt, source, expiresOn, note });
      await this.outbox.publish('rtn.store_credit.issued', ACCOUNT_SUBJECT, a.id, {
        customerId,
        accountId: a.id,
        entryId: e.id,
        amount: amt.toFixed(2),
        currency: a.currency,
        sourceType: source.type,
        sourceId: source.id,
        expiresOn,
        balance: Decimal.of(a.balance).toFixed(2),
      });
      return { entry: toApi<{ id: string }>(e), duplicate: false, balance: Decimal.of(a.balance).toFixed(2) };
    });
  }

  /**
   * Job (OD-42): expire credit past its validity. Debits consume the earliest-expiring credit first, so what is
   * still unspent of the expired credit is: expired credit − (all credit − balance), capped at the balance.
   */
  async expire(today = IST_DATE()): Promise<number> {
    const due = await this.db.query<{ id: string }>(
      `SELECT DISTINCT a.id FROM rtn.store_credit_account a JOIN rtn.store_credit_entry e ON e.account_id = a.id
       WHERE a.balance > 0 AND e.expires_on < $1::date`,
      [today],
    );
    let n = 0;
    for (const d of due)
      await this.db.tx(async () => {
        const a = await this.db.one<AccountRow>(
          `SELECT * FROM rtn.store_credit_account WHERE id = $1 FOR UPDATE`,
          [d.id],
        );
        const s = await this.db.one<{ expired: string; credits: string }>(
          `SELECT coalesce(sum(amount) FILTER (WHERE expires_on < $2::date), 0)::text AS expired,
                  coalesce(sum(amount), 0)::text AS credits
           FROM rtn.store_credit_entry WHERE account_id = $1 AND entry_type IN ('issue','manual_adjust') AND amount > 0`,
          [d.id, today],
        );
        const spent = Decimal.of(s!.credits).sub(a!.balance);
        const left = Decimal.min(
          Decimal.of(a!.balance),
          Decimal.max(Decimal.of(s!.expired).sub(spent), Decimal.ZERO),
        );
        if (!left.gt(0)) return;
        await this.post(a!, {
          entryType: 'expire',
          amount: left.neg(),
          source: { type: 'rtn.store_credit_expiry', id: a!.id },
          note: `Expired on ${today}`,
        });
        n++;
      });
    return n;
  }

  // ---------- views and reports ----------

  async view(customerId: string) {
    const a = await this.db.one<AccountRow & Record<string, unknown>>(
      `SELECT * FROM rtn.store_credit_account WHERE customer_id = $1`,
      [customerId],
    );
    const entries = a
      ? await this.db.query(
          `SELECT id, entry_type, amount, source_type, source_id, expires_on, balance_after, note, created_at
           FROM rtn.store_credit_entry WHERE account_id = $1 ORDER BY created_at DESC, id DESC LIMIT 200`,
          [a.id],
        )
      : [];
    return {
      customerId,
      accountId: a?.id ?? null,
      currency: a?.currency ?? 'INR',
      balance: Decimal.of(a?.balance ?? 0).toFixed(2),
      entries: toApiAll(entries),
    };
  }

  /** Store-credit liability (§4.13 e, Finance): outstanding balance, and movements by entry type. */
  async liability() {
    const total = await this.db.query(
      `SELECT currency, count(*) FILTER (WHERE balance > 0)::int AS accounts, coalesce(sum(balance), 0)::text AS outstanding
       FROM rtn.store_credit_account GROUP BY currency ORDER BY currency`,
    );
    const byType = await this.db.query(
      `SELECT entry_type, count(*)::int AS entries, sum(amount)::text AS amount FROM rtn.store_credit_entry
       GROUP BY entry_type ORDER BY entry_type`,
    );
    return { outstanding: toApiAll(total), byEntryType: toApiAll(byType) };
  }
}
