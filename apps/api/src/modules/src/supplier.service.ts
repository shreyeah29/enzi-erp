import { Inject, Injectable } from '@nestjs/common';
import { Decimal } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { ENV, type Env } from '../../platform/config/env.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { getRow, insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService } from '../../platform/iam/access.service.js';
import { decrypt, encrypt, type Keyring, keyringFromEnv } from '../../platform/iam/crypto.js';
import { OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { ApprovalService, type ApprovalOutcome } from '../../platform/wf/approval.service.js';
import type * as S from './src.schemas.js';

export interface SupplierRow {
  id: string;
  supplier_code: string;
  legal_name: string;
  supplier_type: string;
  country_code: string;
  currency: string;
  payment_term_id: string | null;
  default_incoterm: string | null;
  sourcing_model_default: string | null;
  email: string | null;
  status: string;
  created_at: Date;
}

interface BankRow {
  id: string;
  supplier_id: string;
  bank_name: string;
  account_name: string | null;
  account_no_enc: string;
  account_no_last4: string;
  swift_bic: string | null;
  iban_enc: string | null;
  iban_last4: string | null;
  currency: string;
  status: string;
  requested_by: string | null;
  approval_request_id: string | null;
  verified_by: string | null;
  verified_at: Date | null;
}

export const BANK_SUBJECT = 'src.supplier_bank_account';

/** Supplier master, sites, contacts, payment terms and restricted bank details (spec §4.4, §5.7). */
@Injectable()
export class SupplierService {
  private readonly dataKey: Keyring;

  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(ApprovalService) private readonly approvals: ApprovalService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(ENV) env: Env,
  ) {
    this.dataKey = keyringFromEnv(env);
  }

  // ---------- payment terms ----------
  listPaymentTerms() {
    return this.db
      .query(
        `SELECT t.*, coalesce(json_agg(json_build_object('seq', l.seq, 'percent', l.percent, 'trigger', l.trigger, 'daysAfter', l.days_after)
           ORDER BY l.seq) FILTER (WHERE l.id IS NOT NULL), '[]') AS lines
         FROM src.payment_term t LEFT JOIN src.payment_term_line l ON l.term_id = t.id GROUP BY t.id ORDER BY t.code`,
      )
      .then(toApiAll);
  }

  async paymentTerm(id: string) {
    const t = await getRow(this.db, 'src.payment_term', id, 'Payment term');
    const lines = await this.db.query(`SELECT * FROM src.payment_term_line WHERE term_id = $1 ORDER BY seq`, [
      id,
    ]);
    return { ...toApi(t), lines: toApiAll(lines) };
  }

  /** Terms with schedule lines; the percentages must add up to 100 [OWN DQ 2.7]. */
  async createPaymentTerm(v: z.infer<typeof S.PaymentTermIn>) {
    const total = v.lines.reduce((a, l) => a.add(l.percent), Decimal.ZERO);
    if (!total.eq(100))
      throw AppError.rule('SRC_TERM_PERCENT_NOT_100', `Payment term lines add up to ${total.toString()}%`, {
        total: total.toString(),
      });
    return this.db.tx(async () => {
      const row = await insertRow<{ id: string }>(this.db, 'src.payment_term', {
        code: v.code,
        description: v.description,
      });
      for (const [i, l] of v.lines.entries())
        await insertRow(this.db, 'src.payment_term_line', {
          termId: row.id,
          seq: i + 1,
          percent: l.percent,
          trigger: l.trigger,
          daysAfter: l.daysAfter,
        });
      await this.audit.record({
        action: 'create',
        subjectType: 'src.payment_term',
        subjectId: row.id,
        after: v,
      });
      return this.paymentTerm(row.id);
    });
  }

  // ---------- suppliers ----------
  list(q: { search?: string; status?: string; type?: string }) {
    return this.db
      .query(
        `SELECT s.*, t.code AS payment_term_code FROM src.supplier s LEFT JOIN src.payment_term t ON t.id = s.payment_term_id
         WHERE ($1::text IS NULL OR s.supplier_code ILIKE $1 || '%' OR s.legal_name ILIKE '%' || $1 || '%')
           AND ($2::text IS NULL OR s.status = $2) AND ($3::text IS NULL OR s.supplier_type = $3)
         ORDER BY s.supplier_code LIMIT 1000`,
        [q.search ?? null, q.status ?? null, q.type ?? null],
      )
      .then(toApiAll);
  }

  async row(id: string): Promise<SupplierRow> {
    return getRow<SupplierRow>(this.db, 'src.supplier', id, 'Supplier');
  }

  async get(id: string) {
    const s = await this.row(id);
    const sites = await this.db.query(
      `SELECT * FROM src.supplier_site WHERE supplier_id = $1 ORDER BY name`,
      [id],
    );
    const contacts = await this.db.query(
      `SELECT * FROM src.supplier_contact WHERE supplier_id = $1 ORDER BY is_primary DESC, name`,
      [id],
    );
    const sourcing = await this.db.query(
      `SELECT * FROM src.supplier_style_sourcing WHERE supplier_id = $1 ORDER BY created_at`,
      [id],
    );
    return {
      ...toApi(s),
      sites: toApiAll(sites),
      contacts: toApiAll(contacts),
      sourcingModels: toApiAll(sourcing),
      bankAccount: await this.bankAccount(id),
    };
  }

  private async assertCurrency(code: string) {
    if (!(await this.db.one(`SELECT 1 FROM org.currency WHERE code = $1`, [code])))
      throw AppError.notFound('Currency', code);
  }

  async create(v: z.infer<typeof S.SupplierIn>, opts: { legacyCapture?: boolean } = {}) {
    await this.assertCurrency(v.currency);
    return this.db.tx(async () => {
      if (await this.db.one(`SELECT 1 FROM src.supplier WHERE supplier_code = $1`, [v.supplierCode]))
        throw AppError.conflict('SRC_SUPPLIER_CODE_TAKEN', `Supplier code ${v.supplierCode} exists`);
      const row = await insertRow<SupplierRow>(this.db, 'src.supplier', {
        ...v,
        status: 'prospect',
        legacyCapture: opts.legacyCapture ?? false,
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'src.supplier',
        subjectId: row.id,
        after: row,
      });
      return toApi(row);
    });
  }

  async update(id: string, v: z.infer<typeof S.SupplierPatch>, version?: number) {
    if (v.currency) await this.assertCurrency(v.currency);
    return this.db.tx(async () => {
      const before = await lockRow<SupplierRow>(this.db, 'src.supplier', id, 'Supplier');
      const row = await updateRow<SupplierRow>(this.db, 'src.supplier', id, v, version);
      await this.audit.record({
        action: v.status && v.status !== before.status ? 'state_change' : 'update',
        subjectType: 'src.supplier',
        subjectId: id,
        before,
        after: row,
      });
      return toApi(row);
    });
  }

  async addSite(supplierId: string, v: z.infer<typeof S.SiteIn>) {
    return this.db.tx(async () => {
      const s = await this.row(supplierId);
      let locationId: string | undefined;
      if (v.holdsMaterials) {
        const loc = await this.org.createLocation({
          code: v.holdsMaterials.locationCode,
          name: `${s.legal_name} - ${v.name}`.slice(0, 200),
          type: 'supplier_site',
          legalEntityId: v.holdsMaterials.legalEntityId,
          supplierId,
          addressLine1: v.addressLine1,
          addressLine2: v.addressLine2,
          city: v.city,
          postalCode: v.postalCode,
          countryCode: v.countryCode,
          isOnlineFulfilment: false,
          isSellable: false,
          status: 'active',
        });
        locationId = (loc as { id: string }).id;
      }
      const { holdsMaterials: _h, ...rest } = v;
      const row = await insertRow<{ id: string }>(this.db, 'src.supplier_site', {
        ...rest,
        supplierId,
        locationId,
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'src.supplier_site',
        subjectId: row.id,
        after: row,
      });
      return toApi(row);
    });
  }

  async addContact(supplierId: string, v: z.infer<typeof S.ContactIn>) {
    return this.db.tx(async () => {
      await this.row(supplierId);
      if (v.isPrimary)
        await this.db.query(`UPDATE src.supplier_contact SET is_primary = false WHERE supplier_id = $1`, [
          supplierId,
        ]);
      const row = await insertRow<{ id: string }>(this.db, 'src.supplier_contact', { ...v, supplierId });
      await this.audit.record({
        action: 'create',
        subjectType: 'src.supplier_contact',
        subjectId: row.id,
        after: { supplierId, role: v.role, isPrimary: v.isPrimary },
      });
      return toApi(row);
    });
  }

  async setSourcingModel(supplierId: string, v: z.infer<typeof S.SourcingModelIn>) {
    return this.db.tx(async () => {
      await this.row(supplierId);
      const existing = await this.db.one<{ id: string }>(
        `SELECT id FROM src.supplier_style_sourcing WHERE supplier_id = $1 AND style_id = $2`,
        [supplierId, v.styleId],
      );
      const row = existing
        ? await updateRow(this.db, 'src.supplier_style_sourcing', existing.id, {
            sourcingModel: v.sourcingModel,
          })
        : await insertRow(this.db, 'src.supplier_style_sourcing', { supplierId, ...v });
      await this.audit.record({
        action: existing ? 'update' : 'create',
        subjectType: 'src.supplier_style_sourcing',
        subjectId: row.id as string,
        after: row,
      });
      return toApi(row);
    });
  }

  /** Sourcing model for a supplier × style: the explicit row, else the supplier default. */
  async sourcingModelFor(supplierId: string, styleId: string | null): Promise<string | null> {
    if (styleId) {
      const r = await this.db.one<{ sourcing_model: string }>(
        `SELECT sourcing_model FROM src.supplier_style_sourcing WHERE supplier_id = $1 AND style_id = $2`,
        [supplierId, styleId],
      );
      if (r) return r.sourcing_model;
    }
    return (await this.row(supplierId)).sourcing_model_default;
  }

  async primaryEmail(supplierId: string): Promise<string | null> {
    const c = await this.db.one<{ email: string }>(
      `SELECT email FROM src.supplier_contact WHERE supplier_id = $1 AND email IS NOT NULL ORDER BY is_primary DESC, created_at LIMIT 1`,
      [supplierId],
    );
    return c?.email ?? (await this.row(supplierId)).email;
  }

  /** Is this org location a site of a supplier (materials are shipped to supplier-site locations)? */
  async siteByLocation(locationId: string) {
    return this.db.one<{ id: string; supplier_id: string }>(
      `SELECT id, supplier_id FROM src.supplier_site WHERE location_id = $1 AND status = 'active'`,
      [locationId],
    );
  }

  // ---------- bank details (RESTRICTED, maker-checker) ----------
  private masked(b: BankRow) {
    return {
      id: b.id,
      supplierId: b.supplier_id,
      bankName: b.bank_name,
      accountName: b.account_name,
      accountNoMasked: `****${b.account_no_last4}`,
      swiftBic: b.swift_bic,
      ibanMasked: b.iban_last4 ? `****${b.iban_last4}` : null,
      currency: b.currency,
      status: b.status,
      requestedBy: b.requested_by,
      approvalRequestId: b.approval_request_id,
      verifiedBy: b.verified_by,
      verifiedAt: b.verified_at?.toISOString() ?? null,
    };
  }

  /** Masked view of the active and pending accounts. */
  async bankAccount(supplierId: string) {
    const rows = await this.db.query<BankRow>(
      `SELECT * FROM src.supplier_bank_account WHERE supplier_id = $1 AND status IN ('active','pending_verification') ORDER BY created_at`,
      [supplierId],
    );
    const active = rows.find((r) => r.status === 'active');
    const pending = rows.find((r) => r.status === 'pending_verification');
    return { active: active ? this.masked(active) : null, pending: pending ? this.masked(pending) : null };
  }

  /** Full details for holders of src.supplier.bank.view; every reveal is audited as view_sensitive. */
  async revealBankAccount(supplierId: string) {
    await this.access.assert('src.supplier.bank.view');
    const b = await this.db.one<BankRow>(
      `SELECT * FROM src.supplier_bank_account WHERE supplier_id = $1 AND status = 'active'`,
      [supplierId],
    );
    if (!b) throw AppError.notFound('Active bank account for supplier', supplierId);
    await this.audit.recordDetached({
      action: 'view_sensitive',
      subjectType: BANK_SUBJECT,
      subjectId: b.id,
      after: { fields: ['account_no', 'iban'] },
    });
    return {
      ...this.masked(b),
      accountNo: decrypt(b.account_no_enc, this.dataKey),
      iban: b.iban_enc ? decrypt(b.iban_enc, this.dataKey) : null,
    };
  }

  /**
   * Enter or change bank details. The new account stays pending until a second person verifies it through the
   * SUPPLIER_BANK_CHANGE approval (§11.4: creator ≠ verifier). The previous active account keeps being used meanwhile.
   */
  async requestBankChange(supplierId: string, v: z.infer<typeof S.BankAccountIn>) {
    await this.assertCurrency(v.currency);
    return this.db.tx(async () => {
      const s = await lockRow<SupplierRow>(this.db, 'src.supplier', supplierId, 'Supplier');
      const pending = await this.db.one<BankRow>(
        `SELECT * FROM src.supplier_bank_account WHERE supplier_id = $1 AND status = 'pending_verification'`,
        [supplierId],
      );
      if (pending)
        throw AppError.conflict(
          'SRC_BANK_CHANGE_PENDING',
          'A bank detail change is already waiting for verification',
          { bankAccountId: pending.id },
        );
      const acct = v.accountNo.replace(/[\s-]/g, '');
      const iban = v.iban?.replace(/\s/g, '');
      const row = await insertRow<BankRow>(this.db, 'src.supplier_bank_account', {
        supplierId,
        bankName: v.bankName,
        accountName: v.accountName,
        accountNoEnc: encrypt(acct, this.dataKey),
        accountNoLast4: acct.slice(-4),
        swiftBic: v.swiftBic,
        ibanEnc: iban ? encrypt(iban, this.dataKey) : undefined,
        ibanLast4: iban?.slice(-4),
        currency: v.currency,
        status: 'pending_verification',
        requestedBy: RequestContext.userId(),
      });
      const masked = this.masked(row);
      const req = await this.approvals.request({
        policyCode: 'SUPPLIER_BANK_CHANGE',
        subjectType: BANK_SUBJECT,
        subjectId: row.id,
        snapshot: { supplierCode: s.supplier_code, supplierName: s.legal_name, ...masked },
      });
      await this.db.query(`UPDATE src.supplier_bank_account SET approval_request_id = $2 WHERE id = $1`, [
        row.id,
        req.id,
      ]);
      await this.audit.record({
        action: 'create',
        subjectType: BANK_SUBJECT,
        subjectId: row.id,
        after: masked, // never the plain account number
      });
      return { ...masked, approvalRequestId: req.id };
    });
  }

  /** M5: the bank details being verified (ciphertext changes whenever the account number is re-entered). */
  async bankApprovalState(bankAccountId: string) {
    return this.db.one(
      `SELECT supplier_id, bank_name, account_name, account_no_enc, account_no_last4, swift_bic, iban_enc, currency
       FROM src.supplier_bank_account WHERE id = $1`,
      [bankAccountId],
    );
  }

  /** `bank-account/verify`: the second person approves the pending change (maker-checker enforced by wf). */
  async verifyBankChange(supplierId: string, comment?: string) {
    await this.access.assert('src.supplier.bank.verify');
    const pending = await this.db.one<BankRow>(
      `SELECT * FROM src.supplier_bank_account WHERE supplier_id = $1 AND status = 'pending_verification'`,
      [supplierId],
    );
    if (!pending?.approval_request_id) throw AppError.notFound('Pending bank detail change', supplierId);
    await this.approvals.decide(pending.approval_request_id, 'approve', comment ?? null);
    return this.bankAccount(supplierId);
  }

  async onBankApproved(o: ApprovalOutcome) {
    const b = await lockRow<BankRow>(this.db, 'src.supplier_bank_account', o.subjectId, 'Bank account');
    if (b.status !== 'pending_verification') return;
    if (b.requested_by === o.decidedBy)
      throw AppError.forbidden('WF_MAKER_CHECKER', 'Bank details must be verified by a second person');
    await this.db.query(
      `UPDATE src.supplier_bank_account SET status = 'superseded', updated_at = now(), row_version = row_version + 1
       WHERE supplier_id = $1 AND status = 'active'`,
      [b.supplier_id],
    );
    await updateRow(this.db, 'src.supplier_bank_account', b.id, {
      status: 'active',
      verifiedBy: o.decidedBy,
      verifiedAt: new Date(),
    });
    await this.audit.record({
      action: 'state_change',
      subjectType: BANK_SUBJECT,
      subjectId: b.id,
      after: { status: 'active', verifiedBy: o.decidedBy },
    });
    await this.outbox.publish('src.supplier.bank_verified', 'src.supplier', b.supplier_id, {
      bankAccountId: b.id,
      verifiedBy: o.decidedBy,
    });
  }

  async onBankRejected(o: ApprovalOutcome) {
    await updateRow(this.db, 'src.supplier_bank_account', o.subjectId, { status: 'rejected' });
    await this.audit.record({
      action: 'state_change',
      subjectType: BANK_SUBJECT,
      subjectId: o.subjectId,
      after: { status: 'rejected', comment: o.comment },
    });
  }
}
