import { Inject, Injectable } from '@nestjs/common';
import { Decimal, uuidv7 } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { getRow, insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService } from '../../platform/iam/access.service.js';
import { NumberingService } from '../../platform/numbering/numbering.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import { ApprovalService, type ApprovalOutcome } from '../../platform/wf/approval.service.js';
import type * as S from './fin.schemas.js';

export const JOURNAL_SUBJECT = 'fin.journal_entry';
/** Number series FIN uses; created per fiscal year when a chart of accounts is seeded. */
export const FIN_SERIES: Record<string, string> = {
  JOURNAL: 'JV',
  PAYMENT_RUN: 'PR',
  IC_INVOICE: 'IC',
  DEBIT_NOTE: 'DN',
};

export interface Dimensions {
  locationId?: string | null;
  channel?: string | null;
  seasonId?: string | null;
  supplierId?: string | null;
  customerId?: string | null;
  costCentre?: string | null;
}

export interface JournalLineDraft extends Dimensions {
  accountId: string;
  lineRole?: string | null;
  debit: Decimal;
  credit: Decimal;
  txnCurrency: string;
  txnAmount: Decimal;
  fxRate: Decimal;
  memo?: string | null;
}

export interface JournalDraft {
  legalEntityId: string;
  journalDate: string;
  kind: 'auto' | 'manual' | 'reversal' | 'revaluation';
  eventType?: string | null;
  sourceType?: string | null;
  sourceId?: string | null;
  sourceEventId?: string | null;
  postingKey?: string | null;
  narration?: string | null;
  reversalOfId?: string | null;
  /** Manual journals wait for MANUAL_JOURNAL approval before they count. */
  status?: 'posted' | 'pending_approval';
  lines: JournalLineDraft[];
}

export interface AccountRow {
  id: string;
  legal_entity_id: string;
  code: string;
  name: string;
  account_type: string;
  is_control: boolean;
  currency: string | null;
  system_role: string | null;
  status: string;
}

interface JournalRow {
  id: string;
  journal_no: string;
  legal_entity_id: string;
  journal_date: string;
  kind: string;
  status: string;
  currency: string;
  narration: string | null;
  created_by: string | null;
}

interface LineRow {
  account_id: string;
  line_role: string | null;
  debit: string;
  credit: string;
  txn_currency: string;
  txn_amount: string;
  fx_rate: string;
  location_id: string | null;
  channel: string | null;
  season_id: string | null;
  supplier_id: string | null;
  customer_id: string | null;
  cost_centre: string | null;
  memo: string | null;
}

/**
 * General ledger (spec §4.16 Ledger, §5.19.2). Chart of accounts per legal entity seeded from a template; journals in
 * the entity's functional currency keeping the transaction currency and rate. Every journal balances (checked here and
 * by a deferred constraint trigger), is dated in an open period (NumberingService.assertOpen) and is immutable once
 * posted: corrections are reversals. Manual journals go through MANUAL_JOURNAL approval (§11.4 creator ≠ approver).
 */
@Injectable()
export class LedgerService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(NumberingService) private readonly numbering: NumberingService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(ApprovalService) private readonly approvals: ApprovalService,
  ) {}

  // ---------- settings ----------
  async setting(legalEntityId: string | null, key: string): Promise<string> {
    const r = await this.db.one<{ value: string }>(
      `SELECT value FROM fin.setting WHERE key = $2 AND (legal_entity_id = $1 OR legal_entity_id IS NULL)
       ORDER BY legal_entity_id NULLS LAST LIMIT 1`,
      [legalEntityId, key],
    );
    if (!r) throw AppError.rule('FIN_SETTING_MISSING', `Finance setting ${key} is not configured`);
    return r.value;
  }

  // ---------- chart of accounts ----------
  async accounts(legalEntityId: string) {
    await this.access.assert('fin.gl.view', { legalEntityId });
    return this.db
      .query(`SELECT * FROM fin.account WHERE legal_entity_id = $1 ORDER BY code`, [legalEntityId])
      .then(toApiAll);
  }

  async createAccount(v: z.infer<typeof S.AccountIn>) {
    await this.access.assert('fin.gl.setup', { legalEntityId: v.legalEntityId });
    return this.db.tx(async () => {
      const dup = await this.db.one(`SELECT 1 FROM fin.account WHERE legal_entity_id = $1 AND code = $2`, [
        v.legalEntityId,
        v.code,
      ]);
      if (dup) throw AppError.conflict('FIN_ACCOUNT_EXISTS', `Account ${v.code} already exists`);
      const row = await insertRow(this.db, 'fin.account', v);
      await this.audit.record({
        action: 'create',
        subjectType: 'fin.account',
        subjectId: row.id as string,
        after: row,
      });
      return toApi(row);
    });
  }

  /**
   * Seed a chart of accounts and its posting rules from a template (idempotent: existing codes and rules are kept).
   * Also creates the FIN number series for every fiscal year the entity has.
   */
  async seedChart(v: z.infer<typeof S.SeedCoaIn>) {
    await this.access.assert('fin.gl.setup', { legalEntityId: v.legalEntityId });
    const le = await this.org.legalEntity(v.legalEntityId);
    return this.db.tx(async () => {
      const tpl = await this.db.query<{
        code: string;
        name: string;
        account_type: string;
        is_control: boolean;
        system_role: string | null;
      }>(`SELECT * FROM fin.coa_template_account WHERE template_code = $1 ORDER BY code`, [v.templateCode]);
      if (!tpl.length) throw AppError.notFound('Chart of accounts template', v.templateCode);
      let accounts = 0;
      for (const a of tpl) {
        const r = await this.db.query(
          `INSERT INTO fin.account (id, legal_entity_id, code, name, account_type, is_control, system_role, created_by, updated_by)
           SELECT $1, $2::uuid, $3::varchar, $4, $5, $6, $7::varchar, $8::uuid, $8::uuid
           WHERE NOT EXISTS (SELECT 1 FROM fin.account WHERE legal_entity_id = $2::uuid AND (code = $3::varchar OR system_role = $7::varchar))
           RETURNING id`,
          [
            uuidv7(),
            le.id,
            a.code,
            a.name,
            a.account_type,
            a.is_control,
            a.system_role,
            RequestContext.userId(),
          ],
        );
        accounts += r.length;
      }
      const missing = await this.db.query<{
        event_type: string;
        line_role: string;
        side: string;
        account_id: string;
      }>(
        `SELECT t.event_type, t.line_role, t.side, a.id AS account_id
         FROM fin.coa_template_rule t JOIN fin.account a ON a.legal_entity_id = $1 AND a.code = t.account_code
         WHERE t.template_code = $2 AND NOT EXISTS (
           SELECT 1 FROM fin.posting_rule p WHERE p.legal_entity_id = $1 AND p.event_type = t.event_type
             AND p.line_role = t.line_role AND p.status = 'approved')
         ORDER BY t.event_type, t.line_role`,
        [le.id, v.templateCode],
      );
      // Template rules are part of the reviewed template, so they start approved; later changes need TAX_CONFIG_CHANGE.
      for (const r of missing)
        await insertRow(this.db, 'fin.posting_rule', {
          legalEntityId: le.id,
          eventType: r.event_type,
          lineRole: r.line_role,
          side: r.side,
          accountId: r.account_id,
          validFrom: v.validFrom,
          status: 'approved',
        });
      const rules = missing;
      const series = await this.ensureSeries(le.id);
      await this.audit.record({
        action: 'create',
        subjectType: 'fin.chart_of_accounts',
        subjectId: le.id,
        after: { template: v.templateCode, accounts, rules: rules.length, series },
      });
      return {
        legalEntityId: le.id,
        accountsCreated: accounts,
        rulesCreated: rules.length,
        seriesCreated: series,
      };
    });
  }

  private async ensureSeries(legalEntityId: string): Promise<number> {
    const periods = (await this.numbering.listPeriods(legalEntityId)) as { fiscalYear: string }[];
    const existing = (await this.numbering.listSeries(legalEntityId)) as {
      docType: string;
      fiscalYear: string;
      taxRegistrationId: string | null;
      locationId: string | null;
    }[];
    let n = 0;
    for (const fy of [...new Set(periods.map((p) => p.fiscalYear))]) {
      for (const [docType, prefix] of Object.entries(FIN_SERIES)) {
        if (
          existing.some(
            (s) => s.docType === docType && s.fiscalYear === fy && !s.taxRegistrationId && !s.locationId,
          )
        )
          continue;
        await this.numbering.createSeries({
          docType,
          legalEntityId,
          fiscalYear: fy,
          prefix: `${prefix}${fy.replace('-', '').slice(2, 6)}-`,
          padWidth: 6,
          nextValue: 1,
          gapFree: false,
        });
        n++;
      }
    }
    return n;
  }

  async accountByRole(legalEntityId: string, role: string): Promise<AccountRow> {
    const a = await this.db.one<AccountRow>(
      `SELECT * FROM fin.account WHERE legal_entity_id = $1 AND system_role = $2`,
      [legalEntityId, role],
    );
    if (!a)
      throw AppError.rule('FIN_ACCOUNT_ROLE_MISSING', `No ${role} account in the chart of accounts`, {
        legalEntityId,
        role,
      });
    return a;
  }

  // ---------- journal engine ----------
  /**
   * Validate and write a journal. Lines are in functional currency (debit/credit) with the transaction currency,
   * amount and rate kept. Must run in a transaction.
   */
  async write(d: JournalDraft): Promise<{ id: string; journalNo: string; status: string }> {
    return this.db.tx(async () => {
      if (d.postingKey) {
        const dup = await this.db.one<{ id: string; journal_no: string; status: string }>(
          `SELECT id, journal_no, status FROM fin.journal_entry WHERE legal_entity_id = $1 AND posting_key = $2`,
          [d.legalEntityId, d.postingKey],
        );
        if (dup) return { id: dup.id, journalNo: dup.journal_no, status: dup.status };
      }
      const le = await this.org.legalEntity(d.legalEntityId);
      await this.numbering.assertOpen(d.legalEntityId, d.journalDate, {
        allowSoftClosed: await this.financeMayPostSoftClosed(d.legalEntityId),
      });
      const lines = d.lines.filter((l) => !(l.debit.isZero() && l.credit.isZero()));
      if (lines.length < 2) throw AppError.rule('FIN_JOURNAL_EMPTY', 'A journal needs at least two lines');
      const ids = [...new Set(lines.map((l) => l.accountId))];
      const accts = await this.db.query<AccountRow>(`SELECT * FROM fin.account WHERE id = ANY($1::uuid[])`, [
        ids,
      ]);
      for (const id of ids) {
        const a = accts.find((x) => x.id === id);
        if (!a || a.legal_entity_id !== d.legalEntityId)
          throw AppError.rule('FIN_ACCOUNT_NOT_IN_ENTITY', 'Account does not belong to this legal entity', {
            accountId: id,
          });
        if (a.status !== 'active')
          throw AppError.rule('FIN_ACCOUNT_INACTIVE', `Account ${a.code} is inactive`);
      }
      let dr = Decimal.ZERO;
      let cr = Decimal.ZERO;
      for (const l of lines) {
        if (l.debit.isNegative() || l.credit.isNegative() || (!l.debit.isZero() && !l.credit.isZero()))
          throw AppError.rule('FIN_LINE_INVALID', 'Each line is either a debit or a credit, never negative');
        dr = dr.add(l.debit.round(4));
        cr = cr.add(l.credit.round(4));
      }
      if (!dr.eq(cr))
        throw AppError.rule('FIN_JOURNAL_UNBALANCED', 'Debits and credits must be equal', {
          debit: dr.toFixed(4),
          credit: cr.toFixed(4),
        });
      const journalNo = await this.numbering.next('JOURNAL', {
        legalEntityId: d.legalEntityId,
        date: d.journalDate,
      });
      const status = d.status ?? 'posted';
      const je = await insertRow(this.db, 'fin.journal_entry', {
        journalNo,
        legalEntityId: d.legalEntityId,
        journalDate: d.journalDate,
        kind: d.kind,
        eventType: d.eventType ?? null,
        sourceType: d.sourceType ?? null,
        sourceId: d.sourceId ?? null,
        sourceEventId: d.sourceEventId ?? null,
        postingKey: d.postingKey ?? null,
        currency: le.functionalCurrency,
        status,
        reversalOfId: d.reversalOfId ?? null,
        narration: d.narration ?? null,
        postedAt: status === 'posted' ? new Date() : null,
      });
      let no = 0;
      for (const l of lines) {
        await insertRow(this.db, 'fin.journal_line', {
          journalId: je.id,
          lineNo: ++no,
          accountId: l.accountId,
          lineRole: l.lineRole ?? null,
          debit: l.debit.toFixed(4),
          credit: l.credit.toFixed(4),
          txnCurrency: l.txnCurrency,
          txnAmount: l.txnAmount.toFixed(4),
          fxRate: l.fxRate.toFixed(8),
          locationId: l.locationId ?? null,
          channel: l.channel ?? null,
          seasonId: l.seasonId ?? null,
          supplierId: l.supplierId ?? null,
          customerId: l.customerId ?? null,
          costCentre: l.costCentre ?? null,
          memo: l.memo ?? null,
        });
      }
      await this.audit.record({
        action: 'create',
        subjectType: JOURNAL_SUBJECT,
        subjectId: je.id as string,
        after: { journalNo, kind: d.kind, status, total: dr.toFixed(4), source: d.sourceType ?? null },
      });
      return { id: je.id as string, journalNo, status };
    });
  }

  /** Soft-closed periods accept postings only from Finance users (§6.16 step 3), never from events or jobs. */
  private async financeMayPostSoftClosed(legalEntityId: string): Promise<boolean> {
    if (RequestContext.actor().type !== 'user') return false;
    return this.access.can('fin.gl.post_soft_closed', { legalEntityId });
  }

  // ---------- manual journals ----------
  async createManual(v: z.infer<typeof S.ManualJournalIn>) {
    await this.access.assert('fin.gl.manual', { legalEntityId: v.legalEntityId });
    const le = await this.org.legalEntity(v.legalEntityId);
    const currency = v.currency ?? le.functionalCurrency;
    const rate = v.fxRate
      ? Decimal.of(v.fxRate)
      : await this.org.fxRate(currency, le.functionalCurrency, v.journalDate);
    return this.db.tx(async () => {
      const accts = await this.db.query<AccountRow>(`SELECT * FROM fin.account WHERE id = ANY($1::uuid[])`, [
        v.lines.map((l) => l.accountId),
      ]);
      const control = accts.find((a) => a.is_control);
      if (control)
        throw AppError.rule(
          'FIN_CONTROL_ACCOUNT',
          `Control account ${control.code} cannot be posted manually`,
        );
      const lines: JournalLineDraft[] = v.lines.map((l) => {
        const txn = Decimal.of(Number(l.debit) > 0 ? l.debit : l.credit);
        const fn = txn.mul(rate).round(4);
        return {
          ...l,
          debit: Number(l.debit) > 0 ? fn : Decimal.ZERO,
          credit: Number(l.credit) > 0 ? fn : Decimal.ZERO,
          txnCurrency: currency,
          txnAmount: txn,
          fxRate: rate,
          memo: l.memo ?? null,
        };
      });
      const j = await this.write({
        legalEntityId: v.legalEntityId,
        journalDate: v.journalDate,
        kind: 'manual',
        narration: v.narration,
        status: 'pending_approval',
        lines,
      });
      const req = await this.approvals.request({
        policyCode: 'MANUAL_JOURNAL',
        subjectType: JOURNAL_SUBJECT,
        subjectId: j.id,
        legalEntityId: v.legalEntityId,
        snapshot: { journalNo: j.journalNo, journalDate: v.journalDate, narration: v.narration },
      });
      await this.db.query(`UPDATE fin.journal_entry SET approval_request_id = $2 WHERE id = $1`, [
        j.id,
        req.id,
      ]);
      return { ...(await this.get(j.id, false)), approvalRequestId: req.id };
    });
  }

  /** MANUAL_JOURNAL decision handler: approval posts (period re-checked), rejection keeps the journal as rejected. */
  async onManualDecided(o: ApprovalOutcome, approved: boolean) {
    const j = await lockRow<JournalRow>(this.db, 'fin.journal_entry', o.subjectId, 'Journal');
    if (j.status !== 'pending_approval') return;
    if (approved)
      await this.numbering.assertOpen(j.legal_entity_id, j.journal_date, {
        allowSoftClosed: await this.financeMayPostSoftClosed(j.legal_entity_id),
      });
    const status = approved ? 'posted' : 'rejected';
    await updateRow(this.db, 'fin.journal_entry', j.id, {
      status,
      postedAt: approved ? new Date() : null,
    });
    await this.audit.record({
      action: approved ? 'approve' : 'reject',
      subjectType: JOURNAL_SUBJECT,
      subjectId: j.id,
      before: { status: j.status },
      after: { status, comment: o.comment },
    });
  }

  // ---------- reversal ----------
  async reverse(id: string, v: z.infer<typeof S.ReverseIn>) {
    const j = await getRow<JournalRow>(this.db, 'fin.journal_entry', id, 'Journal');
    await this.access.assert('fin.gl.reverse', { legalEntityId: j.legal_entity_id });
    return this.reverseInternal(id, v.reversalDate ?? j.journal_date, v.reason);
  }

  /** Post the mirror image of a posted journal and mark the original reversed. */
  async reverseInternal(id: string, date: string, reason: string, postingKey?: string) {
    return this.db.tx(async () => {
      const j = await lockRow<JournalRow>(this.db, 'fin.journal_entry', id, 'Journal');
      if (j.status === 'reversed')
        throw AppError.conflict('FIN_ALREADY_REVERSED', 'Journal is already reversed');
      if (j.status !== 'posted')
        throw AppError.rule('FIN_NOT_POSTED', `Only posted journals can be reversed (status ${j.status})`);
      if (j.kind === 'reversal')
        throw AppError.rule('FIN_REVERSAL_OF_REVERSAL', 'A reversal cannot itself be reversed');
      const lines = await this.db.query<LineRow>(
        `SELECT * FROM fin.journal_line WHERE journal_id = $1 ORDER BY line_no`,
        [id],
      );
      const rev = await this.write({
        legalEntityId: j.legal_entity_id,
        journalDate: date,
        kind: 'reversal',
        reversalOfId: id,
        postingKey: postingKey ?? null,
        narration: `Reversal of ${j.journal_no}: ${reason}`,
        lines: lines.map((l) => ({
          accountId: l.account_id,
          lineRole: l.line_role,
          debit: Decimal.of(l.credit),
          credit: Decimal.of(l.debit),
          txnCurrency: l.txn_currency,
          txnAmount: Decimal.of(l.txn_amount),
          fxRate: Decimal.of(l.fx_rate),
          locationId: l.location_id,
          channel: l.channel,
          seasonId: l.season_id,
          supplierId: l.supplier_id,
          customerId: l.customer_id,
          costCentre: l.cost_centre,
          memo: l.memo,
        })),
      });
      await updateRow(this.db, 'fin.journal_entry', id, { status: 'reversed' });
      await this.audit.record({
        action: 'state_change',
        subjectType: JOURNAL_SUBJECT,
        subjectId: id,
        before: { status: 'posted' },
        after: { status: 'reversed', reversalId: rev.id, reason },
      });
      return { reversedId: id, reversal: await this.get(rev.id, false) };
    });
  }

  // ---------- queries ----------
  async list(q: z.infer<typeof S.JournalListQuery>) {
    await this.access.assert('fin.gl.view', { legalEntityId: q.legalEntityId });
    return this.db
      .query(
        `SELECT j.*, (SELECT sum(debit) FROM fin.journal_line l WHERE l.journal_id = j.id) AS total
         FROM fin.journal_entry j WHERE j.legal_entity_id = $1 AND ($2::date IS NULL OR j.journal_date >= $2)
           AND ($3::date IS NULL OR j.journal_date <= $3) AND ($4::text IS NULL OR j.source_type = $4)
           AND ($5::uuid IS NULL OR j.source_id = $5) AND ($6::text IS NULL OR j.status = $6)
         ORDER BY j.journal_date DESC, j.journal_no DESC LIMIT $7`,
        [
          q.legalEntityId,
          q.from ?? null,
          q.to ?? null,
          q.sourceType ?? null,
          q.sourceId ?? null,
          q.status ?? null,
          q.limit,
        ],
      )
      .then(toApiAll);
  }

  async get(id: string, check = true) {
    const j = await getRow<JournalRow>(this.db, 'fin.journal_entry', id, 'Journal');
    if (check) await this.access.assert('fin.gl.view', { legalEntityId: j.legal_entity_id });
    const lines = await this.db.query(
      `SELECT l.*, a.code AS account_code, a.name AS account_name FROM fin.journal_line l
       JOIN fin.account a ON a.id = l.account_id WHERE l.journal_id = $1 ORDER BY l.line_no`,
      [id],
    );
    return { ...toApi(j), lines: toApiAll(lines) };
  }

  /** Journals created for a source document (other modules and tests use this). */
  async forSource(sourceType: string, sourceId: string) {
    const rows = await this.db.query<{ id: string }>(
      `SELECT id FROM fin.journal_entry WHERE source_type = $1 AND source_id = $2 ORDER BY created_at`,
      [sourceType, sourceId],
    );
    return Promise.all(rows.map((r) => this.get(r.id, false)));
  }
}
