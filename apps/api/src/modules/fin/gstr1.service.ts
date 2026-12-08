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
import { LedgerService } from './ledger.service.js';

export const GST_RETURN_SUBJECT = 'tax.gst_return';

const D = (v: string | number | null | undefined) => Decimal.of(v ?? 0);
/** GSTN JSON carries amounts as numbers with two decimals; the sums themselves are Decimal. */
const n2 = (v: Decimal) => Number(v.toFixed(2));
const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

interface DocRow {
  id: string;
  doc_kind: 'tax_invoice' | 'credit_note';
  doc_no: string;
  doc_date: string; // dd-mm-yyyy
  supply_type: 'b2c' | 'b2b' | 'stock_transfer';
  buyer_gstin: string | null;
  seller_state: string;
  place_of_supply_state: string;
  original_tax_document_id: string | null;
  total: string;
  status: 'issued' | 'cancelled';
}

interface LineRow {
  tax_document_id: string;
  hsn_code: string | null;
  qty: string;
  taxable_value: string;
  rate_pct: string;
  cgst: string;
  sgst: string;
  igst: string;
}

interface Amounts {
  txval: Decimal;
  iamt: Decimal;
  camt: Decimal;
  samt: Decimal;
}
const zero = (): Amounts => ({
  txval: Decimal.ZERO,
  iamt: Decimal.ZERO,
  camt: Decimal.ZERO,
  samt: Decimal.ZERO,
});
const addTo = (a: Amounts, l: LineRow, sign = 1) => {
  const s = Decimal.of(sign);
  a.txval = a.txval.add(D(l.taxable_value).mul(s));
  a.iamt = a.iamt.add(D(l.igst).mul(s));
  a.camt = a.camt.add(D(l.cgst).mul(s));
  a.samt = a.samt.add(D(l.sgst).mul(s));
};
const itmDet = (rt: string, a: Amounts) => ({
  rt: Number(rt),
  txval: n2(a.txval),
  iamt: n2(a.iamt),
  camt: n2(a.camt),
  samt: n2(a.samt),
  csamt: 0,
});

type Section = 'b2b' | 'b2cl' | 'b2cs' | 'cdnr' | 'cdnur';

/**
 * GSTR-1 export (spec §4.16 Tax "GSTR-1 data export" [ARCH], §8.2 FIN `tax/gstr1-export?period=`; OD-30 open).
 * Builds the outward-supply return of one GSTIN for one month from the tax document register (tax.tax_document):
 * - B2B: invoices to a registered buyer, which includes inter-GSTIN stock-transfer invoices (distinct persons).
 * - B2CL: inter-state B2C invoices above `gst.b2cl_threshold` [ASM OD-30, default INR 1,00,000]; B2CS: all other
 *   B2C invoices, summarised by supply type, place of supply and rate, net of their credit notes.
 * - CDNR: credit notes to registered buyers; CDNUR: credit notes against B2CL invoices (other B2C credit notes are
 *   netted in B2CS).
 * - HSN summary (credit notes subtract; unit `NOS` [ASM]) and the document summary per series (cancelled counted).
 * [ASM OD-30] The JSON uses the section keys and field names of the GSTN GSTR-1 JSON (b2b, b2cl, b2cs, cdnr, cdnur,
 * hsn, doc_issue; dates dd-mm-yyyy, fp MMYYYY) but is not certified against the GSTN offline tool; a flat CSV with
 * one row per item / summary row goes with it. Both are stored through FilesService under `invoice_8y` retention.
 */
@Injectable()
export class Gstr1Service {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(FilesService) private readonly files: FilesService,
    @Inject(LedgerService) private readonly ledger: LedgerService,
  ) {}

  async export(v: z.infer<typeof S.Gstr1ExportIn>) {
    const reg = await this.db.one<{ id: string; legal_entity_id: string; registration_no: string }>(
      `SELECT id, legal_entity_id, registration_no FROM org.tax_registration WHERE id = $1 AND tax_type = 'IN_GST'`,
      [v.taxRegistrationId],
    );
    if (!reg) throw AppError.notFound('GST registration', v.taxRegistrationId);
    await this.access.assert('fin.tax.manage', { legalEntityId: reg.legal_entity_id });
    const from = `${v.period}-01`;
    return this.db.tx(async () => {
      const docs = await this.db.query<DocRow>(
        `SELECT id, doc_kind, doc_no, to_char(doc_date, 'DD-MM-YYYY') AS doc_date, supply_type, buyer_gstin, seller_state,
                place_of_supply_state, original_tax_document_id, total::text, status
         FROM tax.tax_document
         WHERE tax_registration_id = $1 AND doc_kind IN ('tax_invoice','credit_note')
           AND doc_date >= $2::date AND doc_date < ($2::date + interval '1 month')
         ORDER BY doc_date, doc_no`,
        [reg.id, from],
      );
      const live = docs.filter((d) => d.status === 'issued');
      const lines = await this.db.query<LineRow>(
        `SELECT tax_document_id, hsn_code, qty::text, taxable_value::text, rate_pct::text, cgst::text, sgst::text, igst::text
         FROM tax.tax_document_line WHERE tax_document_id = ANY($1::uuid[]) ORDER BY tax_document_id, line_no`,
        [live.map((d) => d.id)],
      );
      const linesOf = new Map<string, LineRow[]>();
      for (const l of lines) linesOf.set(l.tax_document_id, [...(linesOf.get(l.tax_document_id) ?? []), l]);
      const threshold = D(await this.ledger.setting(reg.legal_entity_id, 'gst.b2cl_threshold'));

      // Originals of credit notes may sit in an earlier period.
      const originalIds = [
        ...new Set(live.flatMap((d) => (d.original_tax_document_id ? [d.original_tax_document_id] : []))),
      ];
      const originals = new Map(
        (
          await this.db.query<DocRow>(
            `SELECT id, doc_kind, doc_no, to_char(doc_date, 'DD-MM-YYYY') AS doc_date, supply_type, buyer_gstin,
                    seller_state, place_of_supply_state, total::text
             FROM tax.tax_document WHERE id = ANY($1::uuid[])`,
            [originalIds],
          )
        ).map((o) => [o.id, o]),
      );
      const isB2cl = (d: DocRow) =>
        !d.buyer_gstin && d.place_of_supply_state !== d.seller_state && D(d.total).gt(threshold);
      const sectionOf = (d: DocRow): Section => {
        if (d.doc_kind === 'tax_invoice') return d.buyer_gstin ? 'b2b' : isB2cl(d) ? 'b2cl' : 'b2cs';
        if (d.buyer_gstin) return 'cdnr';
        const o = d.original_tax_document_id ? originals.get(d.original_tax_document_id) : undefined;
        return o && isB2cl(o) ? 'cdnur' : 'b2cs';
      };

      /** Items per rate of one document (GSTN `itms`). */
      const itms = (d: DocRow) => {
        const byRate = new Map<string, Amounts>();
        for (const l of linesOf.get(d.id) ?? []) {
          const rt = D(l.rate_pct).toFixed(2);
          const a = byRate.get(rt) ?? zero();
          addTo(a, l);
          byRate.set(rt, a);
        }
        return [...byRate].map(([rt, a], i) => ({ num: i + 1, itm_det: itmDet(rt, a) }));
      };

      const b2b = new Map<string, object[]>();
      const b2cl = new Map<string, object[]>();
      const cdnr = new Map<string, object[]>();
      const cdnur: object[] = [];
      const b2cs = new Map<string, { sply_ty: string; pos: string; rt: string; a: Amounts }>();
      const hsn = new Map<string, { hsn: string; rt: string; qty: Decimal; a: Amounts }>();
      const csv: unknown[][] = [];
      const counts: Record<string, number> = { b2b: 0, b2cl: 0, b2cs: 0, cdnr: 0, cdnur: 0 };

      for (const d of live) {
        const section = sectionOf(d);
        counts[section]! += 1;
        const credit = d.doc_kind === 'credit_note';
        const sign = credit ? -1 : 1;
        for (const l of linesOf.get(d.id) ?? []) {
          const rt = D(l.rate_pct).toFixed(2);
          const code = l.hsn_code ?? 'NA';
          const hk = `${code}|${rt}`;
          const h = hsn.get(hk) ?? { hsn: code, rt, qty: Decimal.ZERO, a: zero() };
          h.qty = h.qty.add(D(l.qty).mul(sign));
          addTo(h.a, l, sign);
          hsn.set(hk, h);
          if (section === 'b2cs') {
            const sply = d.place_of_supply_state === d.seller_state ? 'INTRA' : 'INTER';
            const k = `${sply}|${d.place_of_supply_state}|${rt}`;
            const g = b2cs.get(k) ?? { sply_ty: sply, pos: d.place_of_supply_state, rt, a: zero() };
            addTo(g.a, l, sign);
            b2cs.set(k, g);
          }
        }
        if (section === 'b2cs') continue;
        const items = itms(d);
        const head = { val: n2(D(d.total)), pos: d.place_of_supply_state };
        if (section === 'b2b')
          b2b.set(d.buyer_gstin!, [
            ...(b2b.get(d.buyer_gstin!) ?? []),
            { inum: d.doc_no, idt: d.doc_date, ...head, rchrg: 'N', inv_typ: 'R', itms: items },
          ]);
        else if (section === 'b2cl')
          b2cl.set(d.place_of_supply_state, [
            ...(b2cl.get(d.place_of_supply_state) ?? []),
            { inum: d.doc_no, idt: d.doc_date, val: head.val, itms: items },
          ]);
        else if (section === 'cdnr')
          cdnr.set(d.buyer_gstin!, [
            ...(cdnr.get(d.buyer_gstin!) ?? []),
            {
              ntty: 'C',
              nt_num: d.doc_no,
              nt_dt: d.doc_date,
              ...head,
              rchrg: 'N',
              inv_typ: 'R',
              itms: items,
            },
          ]);
        else
          cdnur.push({ typ: 'B2CL', ntty: 'C', nt_num: d.doc_no, nt_dt: d.doc_date, ...head, itms: items });
        for (const it of items)
          csv.push([
            section,
            d.buyer_gstin ?? '',
            d.doc_kind,
            d.doc_no,
            d.doc_date,
            d.place_of_supply_state,
            d.place_of_supply_state === d.seller_state ? 'INTRA' : 'INTER',
            it.itm_det.rt,
            it.itm_det.txval,
            it.itm_det.iamt,
            it.itm_det.camt,
            it.itm_det.samt,
            0,
            head.val,
            '',
            '',
          ]);
      }

      const b2csOut = [...b2cs.values()].map((g) => ({
        sply_ty: g.sply_ty,
        pos: g.pos,
        typ: 'OE',
        ...itmDet(g.rt, g.a),
      }));
      for (const g of b2csOut)
        csv.push([
          'b2cs',
          '',
          '',
          '',
          '',
          g.pos,
          g.sply_ty,
          g.rt,
          g.txval,
          g.iamt,
          g.camt,
          g.samt,
          0,
          '',
          '',
          '',
        ]);
      const hsnOut = [...hsn.values()].map((h, i) => {
        const val = h.a.txval.add(h.a.iamt).add(h.a.camt).add(h.a.samt);
        return {
          num: i + 1,
          hsn_sc: h.hsn,
          desc: '',
          uqc: 'NOS',
          qty: Number(h.qty.toFixed(2)),
          val: n2(val),
          ...itmDet(h.rt, h.a),
        };
      });
      for (const h of hsnOut)
        csv.push([
          'hsn',
          '',
          '',
          '',
          '',
          '',
          '',
          h.rt,
          h.txval,
          h.iamt,
          h.camt,
          h.samt,
          0,
          h.val,
          h.hsn_sc,
          h.qty,
        ]);

      // Document summary: one entry per series (the doc number without its running number), cancelled included.
      const docIssue = (['tax_invoice', 'credit_note'] as const).map((kind, i) => {
        const series = new Map<string, DocRow[]>();
        for (const d of docs.filter((x) => x.doc_kind === kind)) {
          const k = d.doc_no.replace(/\d+$/, '');
          series.set(k, [...(series.get(k) ?? []), d]);
        }
        const out = [...series.values()].map((list, j) => {
          const sorted = [...list].sort(
            (a, b) =>
              Number(a.doc_no.match(/\d+$/)?.[0] ?? 0) - Number(b.doc_no.match(/\d+$/)?.[0] ?? 0) ||
              a.doc_no.localeCompare(b.doc_no),
          );
          const cancel = list.filter((d) => d.status === 'cancelled').length;
          return {
            num: j + 1,
            from: sorted[0]!.doc_no,
            to: sorted[sorted.length - 1]!.doc_no,
            totnum: list.length,
            cancel,
            net_issue: list.length - cancel,
          };
        });
        for (const s of out)
          csv.push([
            'doc_issue',
            '',
            kind,
            `${s.from}..${s.to}`,
            '',
            '',
            '',
            '',
            '',
            '',
            '',
            '',
            '',
            s.totnum,
            s.cancel,
            s.net_issue,
          ]);
        return {
          doc_num: i === 0 ? 1 : 5,
          doc_typ: i === 0 ? 'Invoices for outward supply' : 'Credit Note',
          docs: out,
        };
      });

      const fp = `${v.period.slice(5, 7)}${v.period.slice(0, 4)}`;
      const json = {
        gstin: reg.registration_no,
        fp,
        b2b: [...b2b].map(([ctin, inv]) => ({ ctin, inv })),
        b2cl: [...b2cl].map(([pos, inv]) => ({ pos, inv })),
        b2cs: b2csOut,
        cdnr: [...cdnr].map(([ctin, nt]) => ({ ctin, nt })),
        cdnur,
        hsn: { data: hsnOut },
        doc_issue: { doc_det: docIssue.filter((x) => x.docs.length) },
      };
      const header = [
        'section',
        'counterparty_gstin',
        'doc_kind',
        'doc_no',
        'doc_date',
        'place_of_supply',
        'supply_type',
        'rate',
        'taxable_value',
        'igst',
        'cgst',
        'sgst',
        'cess',
        'value',
        'hsn_or_cancelled',
        'qty_or_net_issued',
      ];
      const csvText = [header, ...csv].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';

      const summary = {
        documents: docs.length,
        cancelled: docs.length - live.length,
        counts,
        taxableValue: n2(Decimal.sum(hsnOut.map((h) => D(h.txval)))),
        igst: n2(Decimal.sum(hsnOut.map((h) => D(h.iamt)))),
        cgst: n2(Decimal.sum(hsnOut.map((h) => D(h.camt)))),
        sgst: n2(Decimal.sum(hsnOut.map((h) => D(h.samt)))),
      };
      const base = `gstr1-${reg.registration_no}-${fp}`;
      const jsonFile = await this.store(`${base}.json`, 'application/json', JSON.stringify(json, null, 2));
      const csvFile = await this.store(`${base}.csv`, 'text/csv', csvText);
      const row = await insertRow<{ id: string }>(this.db, 'tax.gst_return', {
        legalEntityId: reg.legal_entity_id,
        taxRegistrationId: reg.id,
        returnType: 'GSTR1',
        period: v.period,
        documentCount: docs.length,
        summary,
        jsonFileId: jsonFile,
        csvFileId: csvFile,
      });
      for (const [fileId, sortOrder] of [
        [jsonFile, 0],
        [csvFile, 1],
      ] as const)
        await this.files.attach({
          fileId,
          subjectType: GST_RETURN_SUBJECT,
          subjectId: row.id,
          purpose: 'other',
          sortOrder,
        });
      await this.audit.record({
        action: 'export',
        subjectType: GST_RETURN_SUBJECT,
        subjectId: row.id,
        after: { returnType: 'GSTR1', gstin: reg.registration_no, period: v.period, documents: docs.length },
      });
      return {
        ...toApi(row),
        gstin: reg.registration_no,
        data: json,
        files: {
          json: { id: jsonFile, ...(await this.files.downloadUrl(jsonFile)) },
          csv: { id: csvFile, ...(await this.files.downloadUrl(csvFile)) },
        },
      };
    });
  }

  private async store(name: string, mimeType: string, text: string): Promise<string> {
    const data = Buffer.from(text, 'utf8');
    const up = await this.files.createUpload({
      originalName: name,
      mimeType,
      sizeBytes: data.length,
      retentionClass: 'invoice_8y',
    });
    const file = up.file as { id: string; storageKey: string };
    await this.files.storage.put(file.storageKey, data);
    await this.files.confirm(file.id);
    return file.id;
  }

  async list(taxRegistrationId: string) {
    const reg = await this.db.one<{ legal_entity_id: string }>(
      `SELECT legal_entity_id FROM org.tax_registration WHERE id = $1`,
      [taxRegistrationId],
    );
    if (!reg) throw AppError.notFound('GST registration', taxRegistrationId);
    await this.access.assert('fin.tax.view', { legalEntityId: reg.legal_entity_id });
    return this.db
      .query(
        `SELECT * FROM tax.gst_return WHERE tax_registration_id = $1 ORDER BY created_at DESC LIMIT 200`,
        [taxRegistrationId],
      )
      .then(toApiAll);
  }
}
