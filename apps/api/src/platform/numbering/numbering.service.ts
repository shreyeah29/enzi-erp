import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Db } from '../db/db.js';
import { insertRow, toApi, toApiAll, updateRow } from '../db/sql.js';
import { AppError } from '../errors/app-error.js';
import type { FiscalYearIn, NumberSeriesIn } from '../org/org.schemas.js';

export interface SeriesKey {
  legalEntityId: string;
  taxRegistrationId?: string | null;
  locationId?: string | null;
  /** Document date; selects the fiscal year. */
  date: string;
}

/**
 * Document numbering (spec §4.1 rules) and fiscal periods.
 * - `next()` must be called inside the posting transaction. Gap-free series lock the row, so a rollback leaves
 *   no gap (GST invoices, credit notes). Non-gap-free series may skip numbers.
 * - `assertOpen()` refuses postings dated inside a closed period.
 */
@Injectable()
export class NumberingService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async fiscalYearOf(legalEntityId: string, date: string): Promise<string> {
    const p = await this.db.one<{ fiscal_year: string }>(
      `SELECT fiscal_year FROM org.fiscal_period WHERE legal_entity_id = $1 AND $2::date BETWEEN start_date AND end_date
       AND period_no <> 13 LIMIT 1`,
      [legalEntityId, date],
    );
    if (!p)
      throw AppError.rule('FISCAL_PERIOD_MISSING', `No fiscal period covers ${date} for this legal entity`, {
        legalEntityId,
        date,
      });
    return p.fiscal_year;
  }

  async next(docType: string, key: SeriesKey): Promise<string> {
    if (!this.db.inTransaction) throw new Error('NumberingService.next must run inside a transaction');
    const fy = await this.fiscalYearOf(key.legalEntityId, key.date);
    const s = await this.db.one<{ id: string; prefix: string; next_value: string; pad_width: number }>(
      `SELECT id, prefix, next_value, pad_width FROM org.number_series
       WHERE doc_type = $1 AND legal_entity_id = $2 AND tax_registration_id IS NOT DISTINCT FROM $3
         AND location_id IS NOT DISTINCT FROM $4 AND fiscal_year = $5 FOR UPDATE`,
      [docType, key.legalEntityId, key.taxRegistrationId ?? null, key.locationId ?? null, fy],
    );
    if (!s) {
      throw AppError.rule('NUMBER_SERIES_MISSING', `No number series for ${docType} in fiscal year ${fy}`, {
        docType,
        fiscalYear: fy,
        ...key,
      });
    }
    await this.db.query(
      `UPDATE org.number_series SET next_value = next_value + 1, updated_at = now() WHERE id = $1`,
      [s.id],
    );
    return `${s.prefix}${String(s.next_value).padStart(s.pad_width, '0')}`;
  }

  listSeries(legalEntityId?: string) {
    return this.db
      .query(
        `SELECT * FROM org.number_series WHERE ($1::uuid IS NULL OR legal_entity_id = $1) ORDER BY doc_type, fiscal_year`,
        [legalEntityId ?? null],
      )
      .then(toApiAll);
  }

  async createSeries(v: z.infer<typeof NumberSeriesIn>) {
    if (v.gapFree && v.prefix.length > 16)
      throw AppError.rule('GST_PREFIX_TOO_LONG', 'GST document numbers are limited to 16 characters');
    return this.db.tx(async () => {
      const row = await insertRow(this.db, 'org.number_series', v);
      await this.audit.record({
        action: 'create',
        subjectType: 'org.number_series',
        subjectId: row.id as string,
        after: row,
      });
      return toApi(row);
    });
  }

  // ---------- fiscal periods ----------
  listPeriods(legalEntityId: string) {
    return this.db
      .query(`SELECT * FROM org.fiscal_period WHERE legal_entity_id = $1 ORDER BY start_date, period_no`, [
        legalEntityId,
      ])
      .then(toApiAll);
  }

  /** Create monthly periods 1..n for a fiscal year (plus period 13 for year-end adjustments). */
  async createFiscalYear(v: z.infer<typeof FiscalYearIn>) {
    return this.db.tx(async () => {
      const out = [];
      const start = new Date(`${v.startDate}T00:00:00Z`);
      for (let i = 0; i < v.months; i++) {
        const s = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + i, 1));
        const e = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + i + 1, 0));
        out.push(
          await insertRow(this.db, 'org.fiscal_period', {
            legalEntityId: v.legalEntityId,
            fiscalYear: v.fiscalYear,
            periodNo: i + 1,
            startDate: i === 0 ? v.startDate : iso(s),
            endDate: iso(e),
          }),
        );
      }
      const last = out[out.length - 1]!;
      out.push(
        await insertRow(this.db, 'org.fiscal_period', {
          legalEntityId: v.legalEntityId,
          fiscalYear: v.fiscalYear,
          periodNo: 13,
          startDate: last.end_date,
          endDate: last.end_date,
        }),
      );
      await this.audit.record({
        action: 'create',
        subjectType: 'org.fiscal_year',
        subjectId: v.legalEntityId,
        after: { fiscalYear: v.fiscalYear, periods: out.length },
      });
      return toApiAll(out);
    });
  }

  async setPeriodStatus(id: string, status: 'open' | 'soft_closed' | 'closed', version?: number) {
    return this.db.tx(async () => {
      const before = await this.db.one(`SELECT * FROM org.fiscal_period WHERE id = $1 FOR UPDATE`, [id]);
      if (!before) throw AppError.notFound('Fiscal period', id);
      const row = await updateRow(this.db, 'org.fiscal_period', id, { status }, version);
      await this.audit.record({
        action: 'state_change',
        subjectType: 'org.fiscal_period',
        subjectId: id,
        before,
        after: row,
      });
      return toApi(row);
    });
  }

  /**
   * Posting guard (spec §4.1 rules): no posting into a closed period; soft-closed periods accept postings only
   * when `allowSoftClosed` (Finance).
   */
  async assertOpen(
    legalEntityId: string,
    date: string,
    opts: { allowSoftClosed?: boolean } = {},
  ): Promise<void> {
    const p = await this.db.one<{ status: string; fiscal_year: string; period_no: number }>(
      `SELECT status, fiscal_year, period_no FROM org.fiscal_period
       WHERE legal_entity_id = $1 AND $2::date BETWEEN start_date AND end_date AND period_no <> 13 LIMIT 1`,
      [legalEntityId, date],
    );
    if (!p)
      throw AppError.rule('FISCAL_PERIOD_MISSING', `No fiscal period covers ${date}`, {
        legalEntityId,
        date,
      });
    if (p.status === 'closed' || (p.status === 'soft_closed' && !opts.allowSoftClosed)) {
      throw AppError.rule('PERIOD_CLOSED', `Fiscal period ${p.fiscal_year}/${p.period_no} is ${p.status}`, {
        date,
      });
    }
  }
}

const iso = (d: Date) => d.toISOString().slice(0, 10);
