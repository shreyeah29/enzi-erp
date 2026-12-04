import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { Decimal } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { ApprovalService } from '../../platform/wf/approval.service.js';
import type { PriceChangeIn } from './pim.schemas.js';

export interface PriceQuote {
  skuId: string;
  price: string;
  mrp: string | null;
  currency: string;
  pricesIncludeTax: boolean;
  priceList: string;
  priceListItemId: string;
}

/**
 * Pricing (spec §4.2 "Pricing", AC-05). One retail list and one member list in INR. Prices are set per style colour
 * with optional SKU overrides, are effective-dated, and take effect only after PRICE_CHANGE approval.
 */
@Injectable()
export class PriceService implements OnModuleInit {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(ApprovalService) private readonly approvals: ApprovalService,
  ) {}

  onModuleInit() {
    this.approvals.registerHandler('pim.price_change', {
      // M5: the list, date and every line price are what the Founder approves.
      snapshotSubject: async (id) => ({
        header: await this.db.one(`SELECT price_list_id, valid_from FROM pim.price_change WHERE id = $1`, [
          id,
        ]),
        lines: await this.db.query(
          `SELECT line_no, style_colour_id, sku_id, price, mrp FROM pim.price_change_line
           WHERE price_change_id = $1 ORDER BY line_no`,
          [id],
        ),
      }),
      onApproved: (o) => this.apply(o.subjectId, o.requestId),
      onRejected: async (o) => {
        await updateRow(this.db, 'pim.price_change', o.subjectId, { status: 'rejected' });
        await this.audit.record({
          action: 'state_change',
          subjectType: 'pim.price_change',
          subjectId: o.subjectId,
          after: { status: 'rejected', comment: o.comment },
        });
      },
    });
  }

  lists() {
    return this.db.query(`SELECT * FROM pim.price_list ORDER BY code`).then(toApiAll);
  }

  /** Create a price change and submit it for approval in one step. valid_from = start of that day in IST. */
  async propose(v: z.infer<typeof PriceChangeIn>) {
    return this.db.tx(async () => {
      const list = await this.db.one<{ id: string }>(`SELECT id FROM pim.price_list WHERE code = $1`, [
        v.priceList,
      ]);
      if (!list) throw AppError.notFound('Price list', v.priceList);
      const seq = await this.db.one<{ n: string }>(`SELECT nextval('pim.price_change_seq') AS n`);
      const pc = await insertRow(this.db, 'pim.price_change', {
        docNo: `PC-${String(seq!.n).padStart(6, '0')}`,
        priceListId: list.id,
        reason: v.reason,
        validFrom: `${v.validFrom}T00:00:00+05:30`,
        status: 'pending_approval',
      });
      for (const [i, l] of v.lines.entries()) {
        const exists = l.styleColourId
          ? await this.db.one(`SELECT 1 FROM pim.style_colour WHERE id = $1`, [l.styleColourId])
          : await this.db.one(`SELECT 1 FROM pim.sku WHERE id = $1`, [l.skuId]);
        if (!exists)
          throw AppError.notFound(l.styleColourId ? 'Style colour' : 'SKU', l.styleColourId ?? l.skuId);
        await this.db.query(
          `INSERT INTO pim.price_change_line (id, price_change_id, line_no, style_colour_id, sku_id, price, mrp) VALUES (gen_random_uuid(),$1,$2,$3,$4,$5,$6)`,
          [pc.id, i + 1, l.styleColourId ?? null, l.skuId ?? null, l.price, l.mrp ?? null],
        );
      }
      const req = await this.approvals.request({
        policyCode: 'PRICE_CHANGE',
        subjectType: 'pim.price_change',
        subjectId: pc.id as string,
        snapshot: { docNo: pc.doc_no, priceList: v.priceList, validFrom: v.validFrom, lines: v.lines },
      });
      await updateRow(this.db, 'pim.price_change', pc.id as string, { approvalRequestId: req.id });
      await this.audit.record({
        action: 'create',
        subjectType: 'pim.price_change',
        subjectId: pc.id as string,
        after: { ...v },
      });
      return { ...toApi(pc), approvalRequestId: req.id, status: 'pending_approval' };
    });
  }

  /** Approval handler: write price list items. Effective from max(valid_from, approval time). */
  private async apply(priceChangeId: string, approvalRequestId: string) {
    const pc = await lockRow<{ price_list_id: string; valid_from: Date; status: string }>(
      this.db,
      'pim.price_change',
      priceChangeId,
      'Price change',
    );
    if (pc.status !== 'pending_approval')
      throw AppError.conflict('PRICE_CHANGE_NOT_PENDING', `Price change is ${pc.status}`);
    const eff = new Date(Math.max(pc.valid_from.getTime(), Date.now()));
    const lines = await this.db.query<{
      style_colour_id: string | null;
      sku_id: string | null;
      price: string;
      mrp: string | null;
    }>(
      `SELECT style_colour_id, sku_id, price, mrp FROM pim.price_change_line WHERE price_change_id = $1 ORDER BY line_no`,
      [priceChangeId],
    );
    for (const l of lines) {
      const match = `price_list_id = $1 AND style_colour_id IS NOT DISTINCT FROM $2 AND sku_id IS NOT DISTINCT FROM $3`;
      // The next scheduled price (if any) bounds the new one; the price in force at `eff` is closed at `eff`.
      const next = await this.db.one<{ valid_from: Date }>(
        `SELECT valid_from FROM pim.price_list_item WHERE ${match} AND valid_from > $4 ORDER BY valid_from LIMIT 1`,
        [pc.price_list_id, l.style_colour_id, l.sku_id, eff],
      );
      await this.db.query(
        `UPDATE pim.price_list_item SET valid_to = $4, updated_at = now(), row_version = row_version + 1
         WHERE ${match} AND valid_from < $4 AND (valid_to IS NULL OR valid_to > $4)`,
        [pc.price_list_id, l.style_colour_id, l.sku_id, eff],
      );
      // A scheduled price starting exactly at eff is replaced by this newer decision.
      await this.db.query(`DELETE FROM pim.price_list_item WHERE ${match} AND valid_from = $4`, [
        pc.price_list_id,
        l.style_colour_id,
        l.sku_id,
        eff,
      ]);
      await insertRow(this.db, 'pim.price_list_item', {
        priceListId: pc.price_list_id,
        styleColourId: l.style_colour_id,
        skuId: l.sku_id,
        price: l.price,
        mrp: l.mrp,
        validFrom: eff,
        validTo: next?.valid_from ?? null,
        priceChangeId,
        approvalRequestId,
      });
    }
    await updateRow(this.db, 'pim.price_change', priceChangeId, { status: 'approved' });
    await this.audit.record({
      action: 'state_change',
      subjectType: 'pim.price_change',
      subjectId: priceChangeId,
      after: { status: 'approved', effectiveFrom: eff },
    });
    await this.outbox.publish('pim.price.changed', 'pim.price_change', priceChangeId, {
      priceListId: pc.price_list_id,
      effectiveFrom: eff.toISOString(),
      lines: lines.length,
    });
  }

  async get(id: string) {
    const pc = await this.db.one(
      `SELECT pc.*, l.code AS price_list_code FROM pim.price_change pc JOIN pim.price_list l ON l.id = pc.price_list_id WHERE pc.id = $1`,
      [id],
    );
    if (!pc) throw AppError.notFound('Price change', id);
    const lines = await this.db.query(
      `SELECT * FROM pim.price_change_line WHERE price_change_id = $1 ORDER BY line_no`,
      [id],
    );
    return { ...toApi(pc), lines: toApiAll(lines) };
  }

  listChanges(status?: string) {
    return this.db
      .query(
        `SELECT pc.*, l.code AS price_list_code, (SELECT count(*)::int FROM pim.price_change_line x WHERE x.price_change_id = pc.id) AS line_count
         FROM pim.price_change pc JOIN pim.price_list l ON l.id = pc.price_list_id WHERE ($1::text IS NULL OR pc.status = $1)
         ORDER BY pc.created_at DESC LIMIT 500`,
        [status ?? null],
      )
      .then(toApiAll);
  }

  /**
   * The price in force for a SKU at an instant: SKU override first, then its style colour. Members get the member
   * list price when one exists, otherwise retail. The same function serves POS and storefront (AC-05).
   */
  async priceFor(
    skuId: string,
    at: Date = new Date(),
    opts: { member?: boolean } = {},
  ): Promise<PriceQuote | null> {
    const lists = opts.member ? ['MEMBER_INR', 'RETAIL_INR'] : ['RETAIL_INR'];
    for (const code of lists) {
      const r = await this.db.one<{
        id: string;
        price: string;
        mrp: string | null;
        currency: string;
        prices_include_tax: boolean;
        code: string;
      }>(
        `SELECT i.id, i.price, i.mrp, l.currency, l.prices_include_tax, l.code
         FROM pim.price_list_item i JOIN pim.price_list l ON l.id = i.price_list_id
         WHERE l.code = $1 AND i.valid_from <= $3 AND (i.valid_to IS NULL OR i.valid_to > $3)
           AND (i.sku_id = $2 OR i.style_colour_id = (SELECT style_colour_id FROM pim.sku WHERE id = $2))
         ORDER BY (i.sku_id IS NOT NULL) DESC LIMIT 1`,
        [code, skuId, at],
      );
      if (r) {
        return {
          skuId,
          price: Decimal.of(r.price).toFixed(2),
          mrp: r.mrp ? Decimal.of(r.mrp).toFixed(2) : null,
          currency: r.currency,
          pricesIncludeTax: r.prices_include_tax,
          priceList: r.code,
          priceListItemId: r.id,
        };
      }
    }
    return null;
  }

  /** Price list export (current and future prices). */
  async export(code: string) {
    return toApiAll(
      await this.db.query(
        `SELECT l.code AS price_list, coalesce(x.code, k.sku_code) AS item_code, CASE WHEN i.sku_id IS NULL THEN 'style_colour' ELSE 'sku' END AS level,
           i.price, i.mrp, i.valid_from, i.valid_to
         FROM pim.price_list_item i JOIN pim.price_list l ON l.id = i.price_list_id
         LEFT JOIN pim.style_colour x ON x.id = i.style_colour_id LEFT JOIN pim.sku k ON k.id = i.sku_id
         WHERE l.code = $1 AND (i.valid_to IS NULL OR i.valid_to > now()) ORDER BY item_code, i.valid_from`,
        [code],
      ),
    );
  }
}
