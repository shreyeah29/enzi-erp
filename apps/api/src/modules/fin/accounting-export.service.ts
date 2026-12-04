import { Inject, Injectable } from '@nestjs/common';
import { Decimal } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, toApi, toApiAll } from '../../platform/db/sql.js';
import { FilesService } from '../../platform/doc/files.service.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService } from '../../platform/iam/access.service.js';
import type * as S from './fin.schemas.js';

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

const HEADER = [
  'journal_no',
  'journal_date',
  'line_no',
  'account_code',
  'account_name',
  'debit',
  'credit',
  'currency',
  'txn_currency',
  'txn_amount',
  'fx_rate',
  'location_code',
  'channel',
  'cost_centre',
  'kind',
  'event_type',
  'reversal_of_journal_no',
  'narration',
];

/**
 * Accounting export (spec §4.16(a), §9.2 I11; OD-06 open): balanced journals of a period as one CSV per entity, keyed
 * by journal number and line number so a re-export is idempotent for the importing system. Each export is recorded
 * with its file (retention `invoice_8y`), and the journals it carried are marked per target; `onlyNew` exports only
 * journals that target has not received yet.
 */
@Injectable()
export class AccountingExportService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(FilesService) private readonly files: FilesService,
  ) {}

  async export(v: z.infer<typeof S.AccountingExportIn>) {
    await this.access.assert('fin.export.run', { legalEntityId: v.legalEntityId });
    let from = v.from;
    let to = v.to;
    if (v.fiscalYear && v.periodNo) {
      const p = await this.db.one<{ start_date: string; end_date: string }>(
        `SELECT start_date, end_date FROM org.fiscal_period WHERE legal_entity_id = $1 AND fiscal_year = $2 AND period_no = $3`,
        [v.legalEntityId, v.fiscalYear, v.periodNo],
      );
      if (!p) throw AppError.notFound('Fiscal period', `${v.fiscalYear}/${v.periodNo}`);
      from = p.start_date;
      to = p.end_date;
    }
    if (!from || !to) throw AppError.badRequest('FIN_EXPORT_PERIOD', 'Give a fiscal period or a date range');
    return this.db.tx(async () => {
      const journals = await this.db.query<{ id: string; journal_no: string; exported: boolean }>(
        `SELECT j.id, j.journal_no, (x.journal_id IS NOT NULL) AS exported FROM fin.journal_entry j
         LEFT JOIN fin.accounting_export_journal x ON x.journal_id = j.id AND x.target = $4
         WHERE j.legal_entity_id = $1 AND j.journal_date BETWEEN $2 AND $3 AND j.status IN ('posted','reversed')
         ORDER BY j.journal_date, j.journal_no`,
        [v.legalEntityId, from, to, v.target],
      );
      const chosen = v.onlyNew ? journals.filter((j) => !j.exported) : journals;
      const lines = chosen.length
        ? await this.db.query<Record<string, unknown>>(
            `SELECT j.journal_no, to_char(j.journal_date, 'YYYY-MM-DD') AS journal_date, l.line_no, a.code AS account_code,
                    a.name AS account_name, l.debit, l.credit, j.currency, l.txn_currency, l.txn_amount, l.fx_rate,
                    loc.code AS location_code, l.channel, l.cost_centre, j.kind, j.event_type,
                    r.journal_no AS reversal_of_journal_no, j.narration
             FROM fin.journal_entry j JOIN fin.journal_line l ON l.journal_id = j.id JOIN fin.account a ON a.id = l.account_id
             LEFT JOIN org.location loc ON loc.id = l.location_id LEFT JOIN fin.journal_entry r ON r.id = j.reversal_of_id
             WHERE j.id = ANY($1::uuid[]) ORDER BY j.journal_date, j.journal_no, l.line_no`,
            [chosen.map((j) => j.id)],
          )
        : [];
      const money = new Set(['debit', 'credit', 'txn_amount']);
      const csv =
        [
          HEADER,
          ...lines.map((l) =>
            HEADER.map((h) => (money.has(h) ? Decimal.of(l[h] as string).toFixed(4) : l[h])),
          ),
        ]
          .map((r) => r.map(csvCell).join(','))
          .join('\r\n') + '\r\n';
      const data = Buffer.from(csv, 'utf8');
      const up = await this.files.createUpload({
        originalName: `journals-${v.target}-${from}-${to}.csv`,
        mimeType: 'text/csv',
        sizeBytes: data.length,
        retentionClass: 'invoice_8y',
      });
      const file = up.file as { id: string; storageKey: string };
      await this.files.storage.put(file.storageKey, data);
      await this.files.confirm(file.id);
      const newCount = chosen.filter((j) => !j.exported).length;
      const exp = await insertRow<{ id: string }>(this.db, 'fin.accounting_export', {
        legalEntityId: v.legalEntityId,
        target: v.target,
        fromDate: from,
        toDate: to,
        journalCount: chosen.length,
        newJournalCount: newCount,
        fileId: file.id,
      });
      if (chosen.length)
        await this.db.query(
          `INSERT INTO fin.accounting_export_journal (journal_id, target, first_export_id)
           SELECT unnest($1::uuid[]), $2, $3
           ON CONFLICT (journal_id, target) DO UPDATE SET export_count = fin.accounting_export_journal.export_count + 1`,
          [chosen.map((j) => j.id), v.target, exp.id],
        );
      await this.files.attach({
        fileId: file.id,
        subjectType: 'fin.accounting_export',
        subjectId: exp.id,
        purpose: 'other',
        sortOrder: 0,
      });
      await this.audit.record({
        action: 'export',
        subjectType: 'fin.accounting_export',
        subjectId: exp.id,
        after: { from, to, target: v.target, journals: chosen.length, newJournals: newCount },
      });
      return {
        ...toApi(exp),
        lines: lines.length,
        file: { id: file.id, ...(await this.files.downloadUrl(file.id)) },
      };
    });
  }

  async list(legalEntityId: string) {
    await this.access.assert('fin.export.run', { legalEntityId });
    return this.db
      .query(
        `SELECT * FROM fin.accounting_export WHERE legal_entity_id = $1 ORDER BY created_at DESC LIMIT 200`,
        [legalEntityId],
      )
      .then(toApiAll);
  }
}
