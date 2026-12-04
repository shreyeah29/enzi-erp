import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { Decimal } from '@enzi/domain-kernel';
import { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Db } from '../../platform/db/db.js';
import { getRow, insertRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { ApprovalService } from '../../platform/wf/approval.service.js';

const pct = z.union([z.string(), z.number()]).transform(String);
export const HsnIn = z.object({
  code: z.string().regex(/^[0-9]{4,8}$/),
  description: z.string().min(1).max(300),
});
export const TaxRuleIn = z
  .object({
    hsnCodeId: z.uuid(),
    effectiveFrom: z.iso.date(),
    effectiveTo: z.iso.date().optional(),
    unitValueThreshold: z
      .union([z.string().regex(/^\d+(\.\d{1,4})?$/), z.number().positive()])
      .transform(String)
      .optional(),
    rateBelowPct: pct,
    rateAtOrAbovePct: pct.optional(),
    cessPct: pct.default('0'),
  })
  .refine(
    (r) => (r.unitValueThreshold === undefined) === (r.rateAtOrAbovePct === undefined),
    'threshold and rateAtOrAbovePct go together',
  );

export interface TaxRate {
  ruleId: string;
  ratePct: Decimal;
  cessPct: Decimal;
}

/**
 * Tax configuration (spec §4.16 / §5.19 tax masters). HSN codes and GST rate rules. Rule changes need
 * TAX_CONFIG_CHANGE approval (Finance Controller proposes, External Reviewer approves, DQ 1.7) and only approved
 * rules are used.
 */
@Injectable()
export class TaxConfigService implements OnModuleInit {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(ApprovalService) private readonly approvals: ApprovalService,
  ) {}

  onModuleInit() {
    this.approvals.registerHandler('tax.tax_rate_rule', {
      onApproved: async (o) => {
        const r = await getRow<{ hsn_code_id: string; effective_from: string }>(
          this.db,
          'tax.tax_rate_rule',
          o.subjectId,
          'Tax rule',
        );
        // An open-ended approved rule that starts earlier is closed the day before the new one.
        await this.db.query(
          `UPDATE tax.tax_rate_rule SET effective_to = ($2::date - 1), updated_at = now() WHERE hsn_code_id = $1 AND status = 'approved'
             AND effective_from < $2::date AND (effective_to IS NULL OR effective_to >= $2::date)`,
          [r.hsn_code_id, r.effective_from],
        );
        await updateRow(this.db, 'tax.tax_rate_rule', o.subjectId, { status: 'approved' });
        await this.audit.record({
          action: 'state_change',
          subjectType: 'tax.tax_rate_rule',
          subjectId: o.subjectId,
          after: { status: 'approved' },
        });
      },
      onRejected: async (o) => {
        await updateRow(this.db, 'tax.tax_rate_rule', o.subjectId, { status: 'rejected' });
      },
    });
  }

  hsnCodes() {
    return this.db.query(`SELECT * FROM tax.hsn_code ORDER BY code`).then(toApiAll);
  }

  async createHsn(v: z.infer<typeof HsnIn>) {
    return this.db.tx(async () => {
      const row = await insertRow(this.db, 'tax.hsn_code', v);
      await this.audit.record({
        action: 'create',
        subjectType: 'tax.hsn_code',
        subjectId: row.id as string,
        after: row,
      });
      return toApi(row);
    });
  }

  rules(hsnCodeId?: string) {
    return this.db
      .query(
        `SELECT r.*, h.code AS hsn_code FROM tax.tax_rate_rule r JOIN tax.hsn_code h ON h.id = r.hsn_code_id
         WHERE ($1::uuid IS NULL OR r.hsn_code_id = $1) ORDER BY h.code, r.effective_from DESC`,
        [hsnCodeId ?? null],
      )
      .then(toApiAll);
  }

  async proposeRule(v: z.infer<typeof TaxRuleIn>) {
    return this.db.tx(async () => {
      const row = await insertRow(this.db, 'tax.tax_rate_rule', { ...v, status: 'pending_approval' });
      const req = await this.approvals.request({
        policyCode: 'TAX_CONFIG_CHANGE',
        subjectType: 'tax.tax_rate_rule',
        subjectId: row.id as string,
        snapshot: { ...v },
      });
      await updateRow(this.db, 'tax.tax_rate_rule', row.id as string, { approvalRequestId: req.id });
      await this.audit.record({
        action: 'create',
        subjectType: 'tax.tax_rate_rule',
        subjectId: row.id as string,
        after: v,
      });
      return { ...toApi(row), approvalRequestId: req.id };
    });
  }

  private async rule(hsnCodeId: string, onDate: string) {
    const r = await this.db.one<{
      id: string;
      unit_value_threshold: string | null;
      rate_below_pct: string;
      rate_at_or_above_pct: string | null;
      cess_pct: string;
    }>(
      `SELECT id, unit_value_threshold, rate_below_pct, rate_at_or_above_pct, cess_pct FROM tax.tax_rate_rule
       WHERE hsn_code_id = $1 AND status = 'approved' AND effective_from <= $2 AND (effective_to IS NULL OR effective_to >= $2)
       ORDER BY effective_from DESC LIMIT 1`,
      [hsnCodeId, onDate],
    );
    if (!r)
      throw AppError.rule('TAX_RULE_MISSING', 'No approved tax rule for this HSN code on this date', {
        hsnCodeId,
        onDate,
      });
    return r;
  }

  /** GST rate for an HSN code on a date, by taxable value per unit (value-based garment slabs, OD-30). */
  async rateFor(hsnCodeId: string, taxableUnitValue: Decimal | string, onDate: string): Promise<TaxRate> {
    const r = await this.rule(hsnCodeId, onDate);
    const above = r.unit_value_threshold !== null && Decimal.of(taxableUnitValue).gte(r.unit_value_threshold);
    return {
      ruleId: r.id,
      ratePct: Decimal.of(above ? r.rate_at_or_above_pct! : r.rate_below_pct),
      cessPct: Decimal.of(r.cess_pct),
    };
  }

  /**
   * For tax-inclusive prices: the taxable value is price / (1 + rate). Use the lower slab when the value implied by
   * the lower rate is below the threshold, otherwise the higher slab.
   */
  async rateForInclusivePrice(
    hsnCodeId: string,
    inclusiveUnitPrice: Decimal | string,
    onDate: string,
  ): Promise<TaxRate> {
    const r = await this.rule(hsnCodeId, onDate);
    const low = { ruleId: r.id, ratePct: Decimal.of(r.rate_below_pct), cessPct: Decimal.of(r.cess_pct) };
    if (r.unit_value_threshold === null) return low;
    const taxableAtLow = Decimal.of(inclusiveUnitPrice).div(
      Decimal.of(1).add(low.ratePct.add(low.cessPct).div(100)),
    );
    return taxableAtLow.lt(r.unit_value_threshold)
      ? low
      : { ...low, ratePct: Decimal.of(r.rate_at_or_above_pct!) };
  }
}
