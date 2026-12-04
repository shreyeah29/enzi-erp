import { Inject, Injectable } from '@nestjs/common';
import { Decimal, StateMachine } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService, scopeSql } from '../../platform/iam/access.service.js';
import { AuthService } from '../../platform/iam/auth.service.js';
import { MessagingService } from '../../platform/msg/messaging.service.js';
import { NumberingService } from '../../platform/numbering/numbering.service.js';
import { type LocationInfo, OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { type ApprovalOutcome, ApprovalService } from '../../platform/wf/approval.service.js';
import { CustomerService, LoyaltyService } from '../crm/index.js';
import { type MovementInput, StockService } from '../inv/index.js';
import { SellabilityService, StyleService } from '../pim/index.js';
import { applyCash, cashRounding, lineTax, proRata, splitGst } from './pos-math.js';
import type * as S from './pos.schemas.js';
import { RegisterService } from './register.service.js';
import { type SessionRow, SessionService } from './session.service.js';
import { STORE_CREDIT_PORT, type StoreCreditPort } from './store-credit.port.js';

type SaleStatus = 'cart' | 'completed' | 'voided' | 'abandoned';
type SaleType = 'sale' | 'return' | 'exchange';
type Outcome = 'resaleable' | 'damaged' | 'rejected';

/** §10.5 lifecycle (server side). `tendering` and `pending_card_resolution` are cart states with tenders attached. */
export const SaleMachine = new StateMachine<SaleStatus, 'complete' | 'void' | 'abandon'>('POS sale', {
  complete: { from: ['cart'], to: 'completed' },
  void: { from: ['completed'], to: 'voided' },
  abandon: { from: ['cart'], to: 'abandoned' },
});

export const VOID_SUBJECT = 'pos.sale';

export interface SaleRow {
  id: string;
  sale_no: string;
  session_id: string;
  register_id: string;
  location_id: string;
  business_date: string;
  sale_type: SaleType;
  original_sale_id: string | null;
  customer_id: string | null;
  is_member_priced: boolean;
  gross_amount: string;
  tax_amount: string;
  rounding_amount: string;
  net_amount: string;
  return_credit_amount: string;
  points_restore: number;
  payable_amount: string;
  refund_amount: string;
  points_eligible_amount: string;
  invoice_no: string | null;
  credit_note_no: string | null;
  invoice_cancelled_at: Date | null;
  status: SaleStatus;
  completed_at: Date | null;
  void_approval_id: string | null;
  held_at: Date | null;
  receipt_channel: string | null;
  reprint_count: number;
  row_version: number;
}

export interface LineRow {
  id: string;
  sale_id: string;
  line_no: number;
  sku_id: string;
  qty: number;
  unit_price: string;
  mrp: string | null;
  price_list_code: string | null;
  price_list_item_id: string | null;
  hsn_code: string | null;
  tax_rate_pct: string;
  cess_pct: string;
  taxable_amount: string;
  tax_amount: string;
  line_net: string;
  points_allocated_value: string;
  return_of_sale_line_id: string | null;
  return_reason_code_id: string | null;
  inspection_outcome: Outcome | null;
  stock_movement_ids: string[];
}

export interface PaymentRow {
  id: string;
  sale_id: string;
  tender_type: 'cash' | 'card' | 'upi' | 'store_credit' | 'points';
  amount: string;
  tendered_amount: string | null;
  change_amount: string;
  terminal_txn_ref: string | null;
  card_last4: string | null;
  card_scheme: string | null;
  points: number | null;
  otp_challenge_id: string | null;
  store_credit_entry_id: string | null;
  status: 'pending' | 'approved' | 'declined' | 'voided';
}

type CustomerInput = Parameters<CustomerService['findOrCreateByPhone']>[0];
const MONEY_TENDERS = ['cash', 'card', 'upi'];
const LIVE = (p: PaymentRow) => p.status === 'approved' || p.status === 'pending';
const fx = (d: Decimal) => d.toFixed(2);
const isReturn = (l: LineRow) => l.qty < 0;
const accepted = (l: LineRow) => isReturn(l) && l.inspection_outcome !== 'rejected';

/**
 * POS sales, returns and exchanges (spec §4.11, §6.7 W7, §6.10, §10.5–§10.9). Online only: a sale is completed in
 * ONE server transaction (stock, points, store credit, gap-free GST numbers, events) and nothing is ever queued
 * offline (AC-28). The unit price always comes from PIM: there is no discount or price-override path (AC-27).
 */
@Injectable()
export class SaleService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(NumberingService) private readonly numbering: NumberingService,
    @Inject(MessagingService) private readonly messaging: MessagingService,
    @Inject(ApprovalService) private readonly approvals: ApprovalService,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(RegisterService) private readonly registers: RegisterService,
    @Inject(StyleService) private readonly styles: StyleService,
    @Inject(SellabilityService) private readonly sellability: SellabilityService,
    @Inject(StockService) private readonly stock: StockService,
    @Inject(CustomerService) private readonly customers: CustomerService,
    @Inject(LoyaltyService) private readonly loyalty: LoyaltyService,
    @Inject(STORE_CREDIT_PORT) private readonly storeCredit: StoreCreditPort,
    @Inject(AuthService) private readonly auth: AuthService,
  ) {}

  // ---------- loading and guards ----------

  private async load(id: string, perm: string, lock = false): Promise<SaleRow> {
    const s = lock
      ? await lockRow<SaleRow>(this.db, 'pos.sale', id, 'Sale')
      : await this.db.one<SaleRow>(`SELECT * FROM pos.sale WHERE id = $1`, [id]);
    if (!s) throw AppError.notFound('Sale', id);
    await this.access.assert(perm, { locationId: s.location_id });
    return s;
  }

  private lines(saleId: string) {
    return this.db.query<LineRow>(`SELECT * FROM pos.sale_line WHERE sale_id = $1 ORDER BY line_no`, [
      saleId,
    ]);
  }

  private payments(saleId: string) {
    return this.db.query<PaymentRow>(
      `SELECT * FROM pos.sale_payment WHERE sale_id = $1 ORDER BY created_at, id`,
      [saleId],
    );
  }

  private async openSession(sessionId: string): Promise<SessionRow> {
    const s = await this.sessions.row(sessionId);
    if (s.status !== 'open')
      throw AppError.rule('POS_SESSION_NOT_OPEN', `Session ${s.session_no} is ${s.status}: no new sales`);
    return s;
  }

  /** A cart can change only while its session is open and no card / UPI payment has been approved (§10.5). */
  private async assertEditable(sale: SaleRow, opts: { lines?: boolean } = {}) {
    if (sale.status !== 'cart')
      throw AppError.rule('POS_SALE_NOT_CART', `Sale ${sale.sale_no} is ${sale.status}`);
    if (sale.held_at)
      throw AppError.rule('POS_SALE_HELD', `Sale ${sale.sale_no} is on hold: recall it first`);
    await this.openSession(sale.session_id);
    if (opts.lines) {
      const card = await this.db.one(
        `SELECT 1 FROM pos.sale_payment WHERE sale_id = $1 AND status = 'approved' AND tender_type IN ('card','upi')`,
        [sale.id],
      );
      if (card)
        throw AppError.rule(
          'POS_CARD_TENDER_APPROVED',
          'A card / UPI payment is approved: complete the sale or void the payment at the terminal first',
        );
    }
  }

  /** A card approved on a cart that was never completed blocks new sales in the session (§6.7, §10.3). */
  private async assertNoPendingCard(sessionId: string) {
    const p = await this.db.one<{ sale_no: string }>(
      `SELECT x.sale_no FROM pos.sale x WHERE x.session_id = $1 AND x.status = 'cart'
         AND EXISTS (SELECT 1 FROM pos.sale_payment p WHERE p.sale_id = x.id AND p.status = 'approved'
                     AND p.tender_type IN ('card','upi'))`,
      [sessionId],
    );
    if (p)
      throw AppError.rule(
        'POS_PENDING_CARD_PAYMENT',
        `Pending card payment on sale ${p.sale_no}: retry completion or void the card payment first`,
        { saleNo: p.sale_no },
      );
  }

  private async newDoc(session: SessionRow, extra: Record<string, unknown>) {
    const seq = await this.db.one<{ n: string }>(`SELECT nextval('pos.sale_seq')::text AS n`);
    return insertRow<SaleRow>(this.db, 'pos.sale', {
      saleNo: `POS-${seq!.n.padStart(8, '0')}`,
      sessionId: session.id,
      registerId: session.register_id,
      locationId: session.location_id,
      businessDate: String(session.business_date).slice(0, 10),
      status: 'cart',
      ...extra,
    });
  }

  // ---------- cart ----------

  async createCart(v: z.infer<typeof S.CartIn>) {
    return this.db.tx(async () => {
      const session = await this.sessions.lock(v.sessionId);
      await this.access.assert('pos.sale.create', { locationId: session.location_id });
      await this.openSession(session.id);
      await this.assertNoPendingCard(session.id);
      const row = await this.newDoc(session, { saleType: 'sale' });
      await this.audit.record({ action: 'create', subjectType: 'pos.sale', subjectId: row.id, after: row });
      return this.view(row.id);
    });
  }

  /** Price a SKU at the price in force (member list for members) with its GST slab, through PIM sellability. */
  private async priced(skuId: string, qty: number, member: boolean) {
    const q = await this.sellability.assertSellable(skuId, new Date(), { member });
    const info = (await this.styles.skuInfo([skuId]))[0] as { hsnCode?: string | null } | undefined;
    const t = lineTax(q.price, qty, q.taxRatePct, q.cessPct, q.pricesIncludeTax);
    return {
      unitPrice: q.price,
      mrp: q.mrp,
      priceListCode: q.priceList,
      priceListItemId: q.priceListItemId,
      hsnCode: info?.hsnCode ?? null,
      taxRatePct: q.taxRatePct,
      cessPct: q.cessPct,
      taxableAmount: fx(t.taxable),
      taxAmount: fx(t.tax),
      lineNet: fx(t.net),
    };
  }

  async addLine(saleId: string, v: z.infer<typeof S.LineIn>) {
    return this.db.tx(async () => {
      const sale = await this.load(saleId, 'pos.sale.create', true);
      await this.assertEditable(sale, { lines: true });
      const skuId = v.skuId ?? ((await this.styles.skuByBarcode(v.barcode!)) as { id: string }).id;
      const existing = await this.db.one<LineRow>(
        `SELECT * FROM pos.sale_line WHERE sale_id = $1 AND sku_id = $2 AND qty > 0`,
        [saleId, skuId],
      );
      const qty = (existing?.qty ?? 0) + v.qty;
      const p = await this.priced(skuId, qty, sale.is_member_priced);
      if (existing) await updateRow(this.db, 'pos.sale_line', existing.id, { qty, ...p });
      else
        await insertRow(this.db, 'pos.sale_line', {
          saleId,
          lineNo: await this.nextLineNo(saleId),
          skuId,
          qty,
          ...p,
        });
      await this.recalc(sale.id);
      // Read-only availability (§10.7): no reservation in stores; a shortfall is a warning until completion.
      const oh = await this.stock.onHand(skuId, sale.location_id);
      const view = await this.view(saleId);
      return oh.free < qty
        ? {
            ...view,
            stockWarning: { skuId, free: oh.free, requested: qty, hint: 'group_enquiry_or_similar_items' },
          }
        : view;
    });
  }

  private async nextLineNo(saleId: string) {
    const r = await this.db.one<{ n: number }>(
      `SELECT coalesce(max(line_no), 0)::int + 1 AS n FROM pos.sale_line WHERE sale_id = $1`,
      [saleId],
    );
    return r!.n;
  }

  async removeLine(saleId: string, lineId: string) {
    return this.db.tx(async () => {
      const sale = await this.load(saleId, 'pos.sale.create', true);
      await this.assertEditable(sale, { lines: true });
      const del = await this.db.query(
        `DELETE FROM pos.sale_line WHERE id = $1 AND sale_id = $2 RETURNING id`,
        [lineId, saleId],
      );
      if (!del.length) throw AppError.notFound('Sale line', lineId);
      await this.recalc(saleId);
      return this.view(saleId);
    });
  }

  /** Attach the customer by phone (created with consent if new) or id; members get member prices (§4.11). */
  async setCustomer(saleId: string, v: z.infer<typeof S.CustomerIn>) {
    return this.db.tx(async () => {
      const sale = await this.load(saleId, 'pos.sale.create', true);
      await this.assertEditable(sale, { lines: true });
      if ((await this.payments(saleId)).some(LIVE))
        throw AppError.rule('POS_PAYMENTS_EXIST', 'Void the tenders before changing the customer');
      const customerId = await this.resolveCustomer(v, sale.location_id);
      if (sale.original_sale_id) {
        const orig = await this.db.one<{ customer_id: string | null }>(
          `SELECT customer_id FROM pos.sale WHERE id = $1`,
          [sale.original_sale_id],
        );
        if (orig?.customer_id && orig.customer_id !== customerId)
          throw AppError.rule(
            'POS_RETURN_CUSTOMER_MISMATCH',
            'A return belongs to the customer of the original sale',
          );
      }
      const member = await this.loyalty.isMember(customerId);
      await updateRow(this.db, 'pos.sale', saleId, { customerId, isMemberPriced: member });
      await this.reprice(saleId, member);
      await this.recalc(saleId);
      await this.audit.record({
        action: 'update',
        subjectType: 'pos.sale',
        subjectId: saleId,
        after: { customerId, isMemberPriced: member },
      });
      return this.view(saleId);
    });
  }

  private async resolveCustomer(v: z.infer<typeof S.CustomerIn>, locationId: string): Promise<string> {
    if (v.customerId) {
      const c = await this.customers.row(v.customerId);
      if (c.status !== 'active') throw AppError.rule('POS_CUSTOMER_INACTIVE', `The customer is ${c.status}`);
      return c.id;
    }
    const input: CustomerInput = {
      phone: v.phone!,
      firstName: v.firstName,
      lastName: v.lastName,
      email: v.email,
      locationId,
      consents: v.consents,
      consentTextVersion: v.consentTextVersion,
    } as CustomerInput;
    return (await this.customers.findOrCreateByPhone(input, 'store', 'pos')).customer.id;
  }

  /** Server-side price revalidation (§10.3): every sale line takes the price in force now. */
  private async reprice(saleId: string, member: boolean) {
    for (const l of await this.lines(saleId)) {
      if (isReturn(l)) continue;
      await updateRow(this.db, 'pos.sale_line', l.id, await this.priced(l.sku_id, l.qty, member));
    }
  }

  /** Totals from lines and tenders (§6.7 validations, §6.10 step 5). */
  private async recalc(saleId: string, forceCash = false) {
    const lines = await this.lines(saleId);
    const pays = await this.payments(saleId);
    const sold = lines.filter((l) => !isReturn(l));
    const returned = lines.filter(accepted);
    const gross = Decimal.sum(lines.map((l) => l.line_net));
    const tax = Decimal.sum(lines.map((l) => l.tax_amount));
    const soldValue = Decimal.sum(sold.map((l) => l.line_net));
    const returnCredit = Decimal.sum(
      returned.map((l) => Decimal.of(l.line_net).abs().sub(Decimal.of(l.points_allocated_value).abs())),
    );
    const base = soldValue.sub(returnCredit);
    const withCash = forceCash || pays.some((p) => p.tender_type === 'cash' && LIVE(p));
    const rounding = base.gt(0) ? cashRounding(base, withCash) : Decimal.ZERO;
    const payable = base.gt(0) ? base.add(rounding) : Decimal.ZERO;
    const refund = base.isNegative() ? base.neg() : Decimal.ZERO;
    const sale = await this.db.one<SaleRow>(`SELECT * FROM pos.sale WHERE id = $1`, [saleId]);
    const saleType: SaleType = sale!.original_sale_id ? (sold.length ? 'exchange' : 'return') : 'sale';
    await updateRow(this.db, 'pos.sale', saleId, {
      saleType,
      grossAmount: fx(gross),
      taxAmount: fx(tax),
      roundingAmount: fx(rounding),
      netAmount: fx(gross.add(rounding)),
      returnCreditAmount: fx(returnCredit),
      payableAmount: fx(payable),
      refundAmount: fx(refund),
    });
    return { payable, refund, rounding, lines, pays, sold, returned };
  }

  // ---------- tenders ----------

  async addPayment(saleId: string, v: S.PaymentIn) {
    return this.db.tx(async () => {
      const sale = await this.load(saleId, 'pos.sale.create', true);
      await this.assertEditable(sale);
      const t = await this.recalc(saleId, v.tenderType === 'cash');
      const paid = Decimal.sum(t.pays.filter(LIVE).map((p) => p.amount));
      const due = t.payable.sub(paid);
      if (!due.gt(0)) throw AppError.rule('POS_NOTHING_DUE', 'Nothing is due on this sale');
      const tooMuch = (amount: Decimal) => {
        if (amount.gt(due))
          throw AppError.rule('POS_TENDER_EXCEEDS_DUE', 'The tender is more than the amount due', {
            due: fx(due),
          });
      };
      let row: Record<string, unknown>;
      if (v.tenderType === 'cash') {
        const c = applyCash(v.tendered, due);
        row = {
          tenderType: 'cash',
          amount: fx(c.applied),
          tenderedAmount: fx(Decimal.of(v.tendered)),
          changeAmount: fx(c.change),
          status: 'approved',
        };
      } else if (v.tenderType === 'card' || v.tenderType === 'upi') {
        // [ASM OD-23] The terminal provider is not chosen: the till drives the terminal and reports the result here.
        const amount = Decimal.of(v.amount);
        tooMuch(amount);
        row = {
          tenderType: v.tenderType,
          amount: fx(amount),
          status: v.status,
          terminalTxnRef: v.terminalTxnRef,
          cardLast4: v.cardLast4,
          cardScheme: v.cardScheme,
        };
      } else if (v.tenderType === 'store_credit') {
        if (!sale.customer_id)
          throw AppError.rule('POS_CUSTOMER_REQUIRED', 'Store credit needs the customer');
        if (!this.storeCredit.available)
          throw AppError.rule(
            'POS_STORE_CREDIT_UNAVAILABLE',
            'Store credit cannot be used yet (returns module not installed)',
          );
        const amount = Decimal.of(v.amount);
        tooMuch(amount);
        const bal = Decimal.of(await this.storeCredit.balance(sale.customer_id));
        if (amount.gt(bal))
          throw AppError.rule('POS_STORE_CREDIT_INSUFFICIENT', 'Not enough store credit', {
            balance: fx(bal),
          });
        row = { tenderType: 'store_credit', amount: fx(amount), status: 'pending' };
      } else if (v.tenderType === 'points') {
        if (!sale.customer_id || !(await this.loyalty.isMember(sale.customer_id)))
          throw AppError.rule('POS_MEMBER_REQUIRED', 'Points need a member attached to the sale');
        const rule = await this.loyalty.currentRule();
        const amount = Decimal.of(v.points).mul(rule.redeem_inr_per_point).round(2);
        tooMuch(amount);
        // Redeemed (OTP-verified, FIFO lots) in the completion transaction (§6.7).
        row = {
          tenderType: 'points',
          amount: fx(amount),
          points: v.points,
          otpChallengeId: v.otpChallengeId,
          status: 'pending',
        };
      } else throw AppError.badRequest('POS_TENDER_UNKNOWN', 'Unknown tender');
      const p = await insertRow(this.db, 'pos.sale_payment', { saleId, ...row });
      await this.audit.record({
        action: 'create',
        subjectType: 'pos.sale_payment',
        subjectId: p.id as string,
        after: p,
      });
      await this.recalc(saleId);
      return this.view(saleId);
    });
  }

  private async payment(saleId: string, paymentId: string) {
    const p = await this.db.one<PaymentRow>(
      `SELECT * FROM pos.sale_payment WHERE id = $1 AND sale_id = $2 FOR UPDATE`,
      [paymentId, saleId],
    );
    if (!p) throw AppError.notFound('Payment', paymentId);
    return p;
  }

  /** Card / UPI terminal callback relayed by the till: pending → approved / declined (§10.6). */
  async paymentResult(saleId: string, paymentId: string, v: z.infer<typeof S.PaymentResultIn>) {
    return this.db.tx(async () => {
      const sale = await this.load(saleId, 'pos.sale.create', true);
      if (sale.status !== 'cart')
        throw AppError.rule('POS_SALE_NOT_CART', `Sale ${sale.sale_no} is ${sale.status}`);
      const p = await this.payment(saleId, paymentId);
      if (!['card', 'upi'].includes(p.tender_type) || p.status !== 'pending')
        throw AppError.rule('POS_PAYMENT_NOT_PENDING', `The payment is ${p.tender_type} / ${p.status}`);
      await updateRow(this.db, 'pos.sale_payment', p.id, {
        status: v.status,
        terminalTxnRef: v.terminalTxnRef ?? p.terminal_txn_ref,
        cardLast4: v.cardLast4 ?? p.card_last4,
        cardScheme: v.cardScheme ?? p.card_scheme,
      });
      await this.audit.record({
        action: 'state_change',
        subjectType: 'pos.sale_payment',
        subjectId: p.id,
        before: { status: p.status },
        after: { status: v.status, terminalTxnRef: v.terminalTxnRef },
      });
      return this.view(saleId);
    });
  }

  /** Remove a tender from the cart; an approved card is voided at the terminal and the void is recorded (§10.6). */
  async voidPayment(saleId: string, paymentId: string, v: z.infer<typeof S.PaymentVoidIn>) {
    return this.db.tx(async () => {
      const sale = await this.load(saleId, 'pos.sale.create', true);
      if (sale.status !== 'cart')
        throw AppError.rule('POS_SALE_NOT_CART', `Sale ${sale.sale_no} is ${sale.status}`);
      const p = await this.payment(saleId, paymentId);
      if (!LIVE(p)) throw AppError.rule('POS_PAYMENT_NOT_LIVE', `The payment is ${p.status}`);
      await updateRow(this.db, 'pos.sale_payment', p.id, { status: 'voided' });
      await this.audit.record({
        action: 'state_change',
        subjectType: 'pos.sale_payment',
        subjectId: p.id,
        before: { status: p.status },
        after: { status: 'voided', terminalVoidRef: v.terminalVoidRef, note: v.note },
      });
      await this.recalc(saleId);
      return this.view(saleId);
    });
  }

  // ---------- returns and exchanges (§6.10) ----------

  async createReturn(v: z.infer<typeof S.ReturnIn>) {
    return this.db.tx(async () => {
      const session = await this.sessions.lock(v.sessionId);
      await this.access.assert('pos.return.create', { locationId: session.location_id });
      await this.openSession(session.id);
      await this.assertNoPendingCard(session.id);
      const orig = await this.db.one<SaleRow>(`SELECT * FROM pos.sale WHERE id = $1`, [v.originalSaleId]);
      if (!orig || orig.status !== 'completed' || orig.sale_type === 'return')
        throw AppError.rule('POS_ORIGINAL_SALE_INVALID', 'Returns are made against a completed store sale');
      // Cross-store returns of store sales are [FUT] [OWN DQ 8.5]; online orders at a store wait for OD-09.
      if (orig.location_id !== session.location_id)
        throw AppError.rule(
          'POS_CROSS_STORE_RETURN',
          'The sale was made at another store (cross-store returns are not supported)',
        );
      let customerId = orig.customer_id;
      if (!customerId) {
        if (!v.phone)
          throw AppError.rule(
            'POS_CUSTOMER_REQUIRED',
            'Customer tagging is mandatory for a return: give the phone',
          );
        customerId = await this.resolveCustomer(
          { phone: v.phone, consents: [], consentTextVersion: 'v1' },
          session.location_id,
        );
      }
      const row = await this.newDoc(session, {
        saleType: 'return',
        originalSaleId: orig.id,
        customerId,
        isMemberPriced: await this.loyalty.isMember(customerId),
      });
      await this.audit.record({ action: 'create', subjectType: 'pos.sale', subjectId: row.id, after: row });
      return this.view(row.id);
    });
  }

  /** Quantity of an original line already returned (accepted) in completed documents, plus this cart. */
  private async returnedQty(originalLineId: string, cartId: string) {
    const r = await this.db.one<{ n: number }>(
      `SELECT coalesce(-sum(l.qty), 0)::int AS n FROM pos.sale_line l JOIN pos.sale s ON s.id = l.sale_id
       WHERE l.return_of_sale_line_id = $1 AND coalesce(l.inspection_outcome, '') <> 'rejected'
         AND (s.status = 'completed' OR s.id = $2)`,
      [originalLineId, cartId],
    );
    return r!.n;
  }

  /** Values of a returned quantity: the original line's share; rejected goods carry no credit (§6.10 step 3). */
  private returnValues(orig: LineRow, qty: number, outcome: Outcome | null) {
    if (outcome === 'rejected')
      return { taxableAmount: '0.00', taxAmount: '0.00', lineNet: '0.00', pointsAllocatedValue: '0.00' };
    return {
      taxableAmount: fx(proRata(orig.taxable_amount, qty, orig.qty).neg()),
      taxAmount: fx(proRata(orig.tax_amount, qty, orig.qty).neg()),
      lineNet: fx(proRata(orig.line_net, qty, orig.qty).neg()),
      pointsAllocatedValue: fx(proRata(orig.points_allocated_value, qty, orig.qty).neg()),
    };
  }

  async addReturnLine(saleId: string, v: z.infer<typeof S.ReturnLineIn>) {
    return this.db.tx(async () => {
      const sale = await this.load(saleId, 'pos.return.create', true);
      await this.assertEditable(sale, { lines: true });
      if (!sale.original_sale_id)
        throw AppError.rule('POS_NOT_A_RETURN', 'Start a return against the original sale');
      const orig = await this.db.one<LineRow>(
        `SELECT * FROM pos.sale_line WHERE id = $1 AND sale_id = $2 AND qty > 0`,
        [v.originalSaleLineId, sale.original_sale_id],
      );
      if (!orig) throw AppError.notFound('Original sale line', v.originalSaleLineId);
      const done = await this.returnedQty(orig.id, saleId);
      if (v.qty > orig.qty - done)
        throw AppError.rule(
          'POS_RETURN_QTY_EXCEEDED',
          'More than was sold (less what was already returned)',
          {
            sold: orig.qty,
            alreadyReturned: done,
          },
        );
      const reasonId = await this.org.assertReason('return', v.reasonCode, v.note);
      const outcome = v.inspectionOutcome ?? null;
      await insertRow(this.db, 'pos.sale_line', {
        saleId,
        lineNo: await this.nextLineNo(saleId),
        skuId: orig.sku_id,
        qty: -v.qty,
        unitPrice: orig.unit_price,
        mrp: orig.mrp,
        priceListCode: orig.price_list_code,
        priceListItemId: orig.price_list_item_id,
        hsnCode: orig.hsn_code,
        taxRatePct: orig.tax_rate_pct,
        cessPct: orig.cess_pct,
        returnOfSaleLineId: orig.id,
        returnReasonCodeId: reasonId,
        returnNote: v.note ?? null,
        inspectionOutcome: outcome,
        ...this.returnValues(orig, v.qty, outcome),
      });
      await this.recalc(saleId);
      return this.view(saleId);
    });
  }

  /** Counter inspection per returned line (§6.10 step 3, DQ 9.8). */
  async inspect(saleId: string, v: z.infer<typeof S.InspectIn>) {
    return this.db.tx(async () => {
      const sale = await this.load(saleId, 'pos.return.create', true);
      await this.assertEditable(sale, { lines: true });
      for (const i of v.lines) {
        const l = await this.db.one<LineRow>(
          `SELECT * FROM pos.sale_line WHERE id = $1 AND sale_id = $2 AND qty < 0`,
          [i.lineId, saleId],
        );
        if (!l) throw AppError.notFound('Return line', i.lineId);
        const orig = await this.db.one<LineRow>(`SELECT * FROM pos.sale_line WHERE id = $1`, [
          l.return_of_sale_line_id,
        ]);
        await updateRow(this.db, 'pos.sale_line', l.id, {
          inspectionOutcome: i.outcome,
          ...this.returnValues(orig!, -l.qty, i.outcome),
        });
      }
      await this.recalc(saleId);
      return this.view(saleId);
    });
  }

  // ---------- completion (§6.7: ONE transaction) ----------

  async complete(
    saleId: string,
    v: z.infer<typeof S.CompleteIn>,
    deviceToken: string | string[] | undefined,
  ) {
    const result = await this.db.tx(async () => {
      const sale = await this.load(saleId, 'pos.sale.create', true);
      if (sale.original_sale_id)
        await this.access.assert('pos.return.create', { locationId: sale.location_id });
      if (sale.status !== 'cart')
        throw AppError.rule('POS_SALE_NOT_CART', `Sale ${sale.sale_no} is ${sale.status}`);
      if (sale.held_at)
        throw AppError.rule('POS_SALE_HELD', `Sale ${sale.sale_no} is on hold: recall it first`);
      const session = await this.sessions.lock(sale.session_id);
      if (session.status !== 'open')
        throw AppError.rule('POS_SESSION_NOT_OPEN', `Session ${session.session_no} is ${session.status}`);
      await this.registers.assertDevice(await this.registers.row(sale.register_id), deviceToken);
      if (v.receiptChannel !== 'print' && !sale.customer_id)
        throw AppError.rule(
          'POS_RECEIPT_RECIPIENT_REQUIRED',
          'A digital receipt needs the customer attached',
        );
      const before = await this.lines(saleId);
      if (!before.length) throw AppError.rule('POS_SALE_EMPTY', 'The sale has no lines');
      if (sale.original_sale_id && !sale.customer_id)
        throw AppError.rule('POS_CUSTOMER_REQUIRED', 'Customer tagging is mandatory for returns');
      if (before.some((l) => isReturn(l) && !l.inspection_outcome))
        throw AppError.rule(
          'POS_INSPECTION_REQUIRED',
          'Record the counter inspection of every returned line',
        );
      await this.reprice(saleId, sale.is_member_priced);
      const t = await this.recalc(saleId);
      if (!t.sold.length && !t.returned.length)
        throw AppError.rule('POS_NOTHING_TO_COMPLETE', 'Every returned line was rejected at inspection');
      const live = t.pays.filter(LIVE);
      if (live.some((p) => p.status === 'pending' && (p.tender_type === 'card' || p.tender_type === 'upi')))
        throw AppError.rule('POS_PAYMENT_PENDING', 'A card / UPI payment is still waiting for the terminal');
      const paid = Decimal.sum(live.map((p) => p.amount));
      if (!paid.eq(t.payable))
        throw AppError.rule('POS_TENDER_MISMATCH', 'The tenders do not cover the amount due exactly', {
          payable: fx(t.payable),
          tendered: fx(paid),
        });
      const doc = { type: 'pos.sale', id: saleId };

      // Points tender: OTP-verified FIFO redemption in this transaction; pro-rata share per sold line (DQ 13.7).
      let pointsValue = Decimal.ZERO;
      for (const p of live.filter((x) => x.tender_type === 'points')) {
        const r = await this.loyalty.redeem(sale.customer_id!, doc, p.points!, {
          otpChallengeId: p.otp_challenge_id!,
          billAmount: fx(t.payable),
        });
        if (!Decimal.of(r.value).eq(p.amount))
          throw AppError.rule(
            'POS_POINTS_VALUE_CHANGED',
            'The points value changed: re-add the points tender',
          );
        await updateRow(this.db, 'pos.sale_payment', p.id, { status: 'approved' });
        pointsValue = pointsValue.add(p.amount);
      }
      if (pointsValue.gt(0) && t.sold.length) {
        const shares = pointsValue.allocate(
          t.sold.map((l) => l.line_net),
          2,
        );
        for (const [i, l] of t.sold.entries())
          await updateRow(this.db, 'pos.sale_line', l.id, { pointsAllocatedValue: fx(shares[i]!) });
      }
      // Store credit tender (RTN) in this transaction.
      for (const p of live.filter((x) => x.tender_type === 'store_credit')) {
        const r = await this.storeCredit.redeem(sale.customer_id!, p.amount, doc);
        await updateRow(this.db, 'pos.sale_payment', p.id, {
          status: 'approved',
          storeCreditEntryId: r.entryId,
        });
      }

      // Stock (§10.7): sale −available; returns +available, then damaged goods to `damaged` status.
      const loc = (await this.org.location(sale.location_id)) as LocationInfo & {
        name: string;
        code: string;
      };
      const moves: { line: LineRow; m: MovementInput }[] = [];
      const base = {
        locationId: sale.location_id,
        sourceType: 'pos.sale',
        sourceId: saleId,
        businessDate: sale.business_date,
      };
      for (const l of t.sold)
        moves.push({
          line: l,
          m: {
            ...base,
            movementType: 'sale',
            skuId: l.sku_id,
            stockStatus: 'available',
            qty: -l.qty,
            sourceLineId: l.id,
          },
        });
      for (const l of t.returned)
        moves.push({
          line: l,
          m: {
            ...base,
            movementType: 'sale_return',
            skuId: l.sku_id,
            stockStatus: 'available',
            qty: -l.qty,
            sourceLineId: l.id,
          },
        });
      const posted = await this.stock.postMovements(moves.map((x) => x.m));
      const ids = new Map<string, string[]>();
      posted.forEach((pm, i) => ids.set(moves[i]!.line.id, [pm.id]));
      for (const l of t.returned.filter((x) => x.inspection_outcome === 'damaged')) {
        const st = await this.stock.changeStatus({
          skuId: l.sku_id,
          locationId: sale.location_id,
          fromStatus: 'available',
          toStatus: 'damaged',
          qty: -l.qty,
          movementType: 'return_inspection',
          sourceType: 'pos.sale',
          sourceId: saleId,
          sourceLineId: l.id,
        });
        ids.get(l.id)!.push(...st.map((s) => s.id));
      }
      for (const [lineId, mv] of ids)
        await updateRow(this.db, 'pos.sale_line', lineId, { stockMovementIds: mv });

      // Gap-free GST numbers per GSTIN and store (§10.9): invoice for sold lines, credit note for returned lines.
      const key = {
        legalEntityId: loc.legalEntityId,
        taxRegistrationId: loc.taxRegistrationId,
        locationId: sale.location_id,
        date: sale.business_date,
      };
      const invoiceNo = t.sold.length ? await this.numbering.next('POS_INVOICE', key) : null;
      const creditNoteNo = t.returned.length ? await this.numbering.next('POS_CREDIT_NOTE', key) : null;

      const eligible = Decimal.sum(
        live.filter((p) => MONEY_TENDERS.includes(p.tender_type)).map((p) => p.amount),
      );
      const ret = t.returned.length ? await this.returnFigures(sale, t.returned) : null;
      const r = SaleMachine.transition(sale.status, 'complete');
      if (!r.ok) throw AppError.conflict(r.code, r.message, r.details);
      const done = await updateRow<SaleRow>(this.db, 'pos.sale', saleId, {
        status: r.value,
        completedAt: new Date(),
        completedBy: this.access.requireUserId(),
        clientTimestamp: new Date(v.clientTimestamp),
        receiptChannel: v.receiptChannel,
        invoiceNo,
        creditNoteNo,
        pointsEligibleAmount: fx(eligible),
        pointsRestore: ret?.restorePoints ?? 0,
      });
      await this.audit.record({
        action: 'state_change',
        subjectType: 'pos.sale',
        subjectId: saleId,
        before: { status: sale.status },
        after: { status: r.value, invoiceNo, creditNoteNo, payable: fx(t.payable), refund: fx(t.refund) },
      });

      const lines = await this.lines(saleId);
      const pays = (await this.payments(saleId)).filter((p) => p.status === 'approved');
      const common = {
        saleId,
        saleNo: done.sale_no,
        saleType: done.sale_type,
        sessionId: done.session_id,
        registerId: done.register_id,
        locationId: done.location_id,
        legalEntityId: loc.legalEntityId,
        businessDate: done.business_date,
        customerId: done.customer_id,
        completedAt: done.completed_at!.toISOString(),
      };
      const sold = lines.filter((l) => !isReturn(l));
      if (sold.length)
        await this.outbox.publish('pos.sale.completed', 'pos.sale', saleId, {
          ...common,
          isMemberPriced: done.is_member_priced,
          invoiceNo,
          grossAmount: fx(Decimal.sum(sold.map((l) => l.line_net))),
          taxAmount: fx(Decimal.sum(sold.map((l) => l.tax_amount))),
          roundingAmount: done.rounding_amount,
          netAmount: done.net_amount,
          payableAmount: done.payable_amount,
          netPaidAmount: fx(eligible),
          pointsEligibleAmount: fx(eligible),
          lines: sold.map((l) => ({
            lineId: l.id,
            skuId: l.sku_id,
            qty: l.qty,
            unitPrice: l.unit_price,
            hsnCode: l.hsn_code,
            taxRatePct: l.tax_rate_pct,
            taxableAmount: l.taxable_amount,
            taxAmount: l.tax_amount,
            lineNet: l.line_net,
            pointsAllocatedValue: l.points_allocated_value,
          })),
          tenders: pays.map((p) => ({
            tenderType: p.tender_type,
            amount: p.amount,
            terminalTxnRef: p.terminal_txn_ref,
            points: p.points,
            storeCreditEntryId: p.store_credit_entry_id,
          })),
        });
      if (ret) {
        const retLines = lines.filter(isReturn);
        await this.outbox.publish('pos.return.completed', 'pos.sale', saleId, {
          ...common,
          returnId: saleId,
          originalSourceType: 'pos.sale',
          originalSourceId: done.original_sale_id,
          originalInvoiceNo: ret.originalInvoiceNo,
          creditNoteNo,
          returnedValue: ret.returnedValue,
          returnedAmount: ret.returnedAmount,
          restorePoints: ret.restorePoints,
          // RTN issues the refund to store credit (DQ 9.6): no fee; cash / card refunds are not offered.
          refundToStoreCredit: done.refund_amount,
          lines: retLines
            .filter((l) => l.inspection_outcome !== 'rejected')
            .map((l) => ({
              lineId: l.id,
              skuId: l.sku_id,
              qty: -l.qty,
              originalSaleLineId: l.return_of_sale_line_id,
              lineNet: fx(Decimal.of(l.line_net).neg()),
              taxAmount: fx(Decimal.of(l.tax_amount).neg()),
              pointsAllocatedValue: fx(Decimal.of(l.points_allocated_value).abs()),
              inspectionOutcome: l.inspection_outcome,
            })),
          rejectedLines: retLines
            .filter((l) => l.inspection_outcome === 'rejected')
            .map((l) => ({ lineId: l.id, skuId: l.sku_id, qty: -l.qty })),
        });
      }
      if (v.receiptChannel !== 'print') await this.sendReceiptInternal(done, v.receiptChannel, loc);
      return done;
    });
    return { ...(await this.view(result.id)), receipt: await this.receipt(result.id, false) };
  }

  /** Figures for the return event: credit value, the CRM earn base share and points to restore (AC-32). */
  private async returnFigures(sale: SaleRow, returned: LineRow[]) {
    const orig = await this.db.one<SaleRow>(`SELECT * FROM pos.sale WHERE id = $1`, [sale.original_sale_id]);
    const origSold = await this.db.one<{ v: string }>(
      `SELECT coalesce(sum(line_net), 0)::text AS v FROM pos.sale_line WHERE sale_id = $1 AND qty > 0`,
      [orig!.id],
    );
    const pts = await this.db.one<{ points: number; value: string }>(
      `SELECT coalesce(sum(points), 0)::int AS points, coalesce(sum(amount), 0)::text AS value FROM pos.sale_payment
       WHERE sale_id = $1 AND tender_type = 'points' AND status = 'approved'`,
      [orig!.id],
    );
    const returnedValue = Decimal.sum(returned.map((l) => Decimal.of(l.line_net).abs()));
    const soldValue = Decimal.of(origSold!.v);
    const returnedAmount = soldValue.gt(0)
      ? returnedValue.mul(orig!.points_eligible_amount).div(soldValue).round(2)
      : Decimal.ZERO;
    const ptsValue = Decimal.sum(returned.map((l) => Decimal.of(l.points_allocated_value).abs()));
    const restorePoints =
      pts!.points > 0 && Decimal.of(pts!.value).gt(0)
        ? ptsValue.mul(pts!.points).div(pts!.value).round(0).toNumber()
        : 0;
    return {
      originalInvoiceNo: orig!.invoice_no,
      returnedValue: fx(returnedValue),
      returnedAmount: fx(returnedAmount),
      restorePoints,
    };
  }

  // ---------- void (§6.7 Void) ----------

  async requestVoid(saleId: string, v: z.infer<typeof S.VoidIn>) {
    return this.db.tx(async () => {
      const sale = await this.load(saleId, 'pos.sale.void', true);
      if (sale.status !== 'completed')
        throw AppError.rule('POS_SALE_NOT_COMPLETED', `Sale ${sale.sale_no} is ${sale.status}`);
      // [ASM §6.7] Returns and exchanges are corrected by a new return, not voided (their credit belongs to RTN).
      if (sale.sale_type !== 'sale') throw AppError.rule('POS_VOID_NOT_ALLOWED', 'Only a sale can be voided');
      const session = await this.sessions.row(sale.session_id);
      if (session.status !== 'open')
        throw AppError.rule(
          'POS_VOID_SESSION_CLOSED',
          'After the session closes, corrections go through a return',
        );
      if (sale.void_approval_id) {
        const pending = await this.db.one(
          `SELECT 1 FROM wf.approval_request WHERE id = $1 AND status = 'pending'`,
          [sale.void_approval_id],
        );
        if (pending) throw AppError.conflict('POS_VOID_PENDING', 'A void is already waiting for approval');
      }
      const loc = await this.org.location(sale.location_id);
      const req = await this.approvals.request({
        policyCode: 'POS_SALE_VOID',
        subjectType: VOID_SUBJECT,
        subjectId: saleId,
        snapshot: {
          saleNo: sale.sale_no,
          invoiceNo: sale.invoice_no,
          netAmount: sale.net_amount,
          reason: v.reason,
        },
        legalEntityId: loc.legalEntityId,
        locationId: sale.location_id,
      });
      await updateRow(this.db, 'pos.sale', saleId, {
        voidReason: v.reason,
        voidRequestedBy: RequestContext.userId(),
        voidApprovalId: req.id,
      });
      await this.audit.record({
        action: 'update',
        subjectType: 'pos.sale',
        subjectId: saleId,
        after: { voidRequested: true, reason: v.reason, approvalRequestId: req.id },
      });
      return { ...(await this.view(saleId)), approvalRequestId: req.id };
    });
  }

  /**
   * The Store Manager decides a pending void on the till (§10.4 "Approve void"): their PIN is checked on this
   * registered device (same lockout as PIN sign-in), the device must belong to the sale's store, and the decision then
   * goes through the approval engine as the manager, so the STORE_MANAGER role, scope and maker-checker rules apply.
   */
  async decideVoidOnTill(
    saleId: string,
    v: z.infer<typeof S.TillVoidDecisionIn>,
    deviceToken: string | string[] | undefined,
  ) {
    const sale = await this.load(saleId, 'pos.sale.view');
    if (!sale.void_approval_id)
      throw AppError.rule('POS_VOID_NOT_REQUESTED', `No void is requested on sale ${sale.sale_no}`);
    // A wrong manager PIN is not a failure of the cashier's own session: answer 403 (not 401) so the till does not
    // refresh its token and resend the same PIN.
    const manager = await this.auth
      .verifyPin(deviceToken, { userId: v.managerUserId }, v.pin)
      .catch((e: unknown) => {
        if (e instanceof AppError && e.status === 401) throw AppError.forbidden(e.code, e.message);
        throw e;
      });
    if (manager.device.locationId !== sale.location_id)
      throw AppError.forbidden('POS_DEVICE_WRONG_STORE', 'This device belongs to another store');
    const ctx = RequestContext.current();
    const decided = await RequestContext.run(
      {
        ...ctx,
        cache: new Map(),
        deviceId: manager.device.id,
        actor: { type: 'user', id: manager.userId, email: manager.email, mfa: true },
      },
      () => this.approvals.decide(sale.void_approval_id!, v.decision, v.comment ?? null, 'web'),
    );
    return { ...(await this.view(saleId)), approvalStatus: decided.status };
  }

  // ---------- hold and recall (§10.4 cart) ----------

  /** Park a cart (no live tender on it) so the till can serve the next customer. */
  async hold(saleId: string, v: z.infer<typeof S.HoldIn>) {
    return this.db.tx(async () => {
      const sale = await this.load(saleId, 'pos.sale.create', true);
      await this.assertEditable(sale);
      if (sale.sale_type !== 'sale')
        throw AppError.rule(
          'POS_HOLD_NOT_ALLOWED',
          'Only a sale cart can be held; finish or clear the return',
        );
      if ((await this.payments(saleId)).some(LIVE))
        throw AppError.rule(
          'POS_HOLD_HAS_PAYMENTS',
          'The cart has a payment: complete the sale or void the payment before holding it',
        );
      await updateRow(this.db, 'pos.sale', saleId, {
        heldAt: new Date(),
        heldBy: RequestContext.userId(),
        holdNote: v.note ?? null,
      });
      await this.audit.record({
        action: 'update',
        subjectType: 'pos.sale',
        subjectId: saleId,
        after: { held: true, note: v.note ?? null },
      });
      return this.view(saleId);
    });
  }

  /** Bring a held cart back to the till; it must still be in an open session. */
  async recall(saleId: string) {
    return this.db.tx(async () => {
      const sale = await this.load(saleId, 'pos.sale.create', true);
      if (sale.status !== 'cart' || !sale.held_at)
        throw AppError.rule('POS_SALE_NOT_HELD', `Sale ${sale.sale_no} is not on hold`);
      await this.openSession(sale.session_id);
      await updateRow(this.db, 'pos.sale', saleId, { heldAt: null, heldBy: null, holdNote: null });
      await this.audit.record({
        action: 'update',
        subjectType: 'pos.sale',
        subjectId: saleId,
        after: { held: false },
      });
      return this.view(saleId);
    });
  }

  /** Carts on hold in a session, newest first. */
  async held(sessionId: string) {
    const session = await this.sessions.row(sessionId);
    await this.access.assert('pos.sale.view', { locationId: session.location_id });
    const rows = await this.db.query(
      `SELECT s.id, s.sale_no, s.held_at, s.hold_note, s.gross_amount, s.customer_id, u.display_name AS held_by_name,
              (SELECT count(*)::int FROM pos.sale_line l WHERE l.sale_id = s.id) AS line_count,
              (SELECT coalesce(sum(l.qty), 0)::int FROM pos.sale_line l WHERE l.sale_id = s.id) AS item_count
       FROM pos.sale s LEFT JOIN iam."user" u ON u.id = s.held_by
       WHERE s.session_id = $1 AND s.status = 'cart' AND s.held_at IS NOT NULL
       ORDER BY s.held_at DESC`,
      [sessionId],
    );
    return toApiAll(rows);
  }

  /** Approval handler: reverse every effect (stock, points, store credit, tenders) and cancel the invoice. */
  async onVoidDecided(o: ApprovalOutcome, approved: boolean) {
    const sale = await lockRow<SaleRow>(this.db, 'pos.sale', o.subjectId, 'Sale');
    if (!approved) {
      await this.audit.record({
        action: 'reject',
        subjectType: 'pos.sale',
        subjectId: sale.id,
        after: { void: 'rejected', comment: o.comment },
      });
      return;
    }
    const session = await this.sessions.row(sale.session_id);
    if (session.status !== 'open')
      throw AppError.rule(
        'POS_VOID_SESSION_CLOSED',
        'The session has closed: correct the sale through a return',
      );
    const r = SaleMachine.transition(sale.status, 'void');
    if (!r.ok) throw AppError.conflict(r.code, r.message, r.details);
    const voidDoc = { type: 'pos.sale_void', id: sale.id };
    const orig = { type: 'pos.sale', id: sale.id };
    const lines = await this.lines(sale.id);
    const movementIds = lines.flatMap((l) => l.stock_movement_ids ?? []);
    if (movementIds.length)
      await this.stock.reverse(movementIds, { sourceType: 'pos.sale_void', sourceId: sale.id });
    const pays = (await this.payments(sale.id)).filter((p) => p.status === 'approved');
    if (sale.customer_id) {
      if (pays.some((p) => p.tender_type === 'points'))
        await this.loyalty.restoreRedeemed(sale.customer_id, orig, voidDoc);
      if (Decimal.of(sale.points_eligible_amount).gt(0))
        await this.loyalty.reverseEarn(sale.customer_id, orig, sale.points_eligible_amount, voidDoc);
    }
    for (const p of pays.filter((x) => x.tender_type === 'store_credit' && x.store_credit_entry_id))
      await this.storeCredit.reverse(p.store_credit_entry_id!, voidDoc);
    await this.db.query(
      `UPDATE pos.sale_payment SET status = 'voided', updated_at = now(), row_version = row_version + 1
       WHERE sale_id = $1 AND status = 'approved'`,
      [sale.id],
    );
    await updateRow(this.db, 'pos.sale', sale.id, {
      status: r.value,
      voidedBy: o.decidedBy,
      voidedAt: new Date(),
      invoiceCancelledAt: new Date(),
    });
    await this.audit.record({
      action: 'state_change',
      subjectType: 'pos.sale',
      subjectId: sale.id,
      before: { status: sale.status },
      after: { status: r.value, approvalRequestId: o.requestId },
    });
    await this.outbox.publish('pos.sale.voided', 'pos.sale', sale.id, {
      saleId: sale.id,
      saleNo: sale.sale_no,
      invoiceNo: sale.invoice_no,
      locationId: sale.location_id,
      businessDate: sale.business_date,
      customerId: sale.customer_id,
      netAmount: sale.net_amount,
      lines: lines
        .filter((l) => !isReturn(l))
        .map((l) => ({ skuId: l.sku_id, qty: l.qty, lineNet: l.line_net })),
      tenders: pays.map((p) => ({
        tenderType: p.tender_type,
        amount: p.amount,
        terminalTxnRef: p.terminal_txn_ref,
      })),
    });
  }

  // ---------- views, receipts, lookup ----------

  /**
   * `fin.tax_document.issued` back-link: the sale's GST invoice, or its credit note when the sale has no invoice
   * (a pure return). An exchange keeps the invoice.
   */
  async linkTaxDocument(saleId: string, taxDocumentId: string, docKind: string) {
    await this.db.query(
      `UPDATE pos.sale SET tax_document_id = $2, updated_at = now()
       WHERE id = $1 AND tax_document_id IS DISTINCT FROM $2 AND ($3 = 'tax_invoice' OR tax_document_id IS NULL)`,
      [saleId, taxDocumentId, docKind],
    );
  }

  async get(id: string) {
    await this.load(id, 'pos.sale.view');
    return this.view(id);
  }

  async view(id: string) {
    const s = await this.db.one<SaleRow>(`SELECT * FROM pos.sale WHERE id = $1`, [id]);
    if (!s) throw AppError.notFound('Sale', id);
    const lines = await this.lines(id);
    const info = new Map(
      (
        (await this.styles.skuInfo([...new Set(lines.map((l) => l.sku_id))])) as Record<string, unknown>[]
      ).map((i) => [i.id as string, i]),
    );
    const pays = await this.payments(id);
    const live = Decimal.sum(pays.filter(LIVE).map((p) => p.amount));
    return {
      ...toApi<Record<string, unknown>>(s),
      amountDue: fx(Decimal.max(Decimal.of(s.payable_amount).sub(live), Decimal.ZERO)),
      allowedActions: SaleMachine.allowedActions(s.status),
      lines: lines.map((l) => {
        const i = info.get(l.sku_id) ?? {};
        return {
          ...toApi<Record<string, unknown>>(l),
          skuCode: i.skuCode,
          styleName: i.styleName,
          colourName: i.colourName,
          sizeCode: i.sizeCode,
          barcode: i.barcode,
        };
      }),
      payments: toApiAll(pays as unknown as Record<string, unknown>[]),
    };
  }

  /** GST tax invoice / credit note content (§10.9, OD-30). Reprints are marked DUPLICATE. */
  async receipt(id: string, duplicate: boolean) {
    const s = await this.db.one<SaleRow>(`SELECT * FROM pos.sale WHERE id = $1`, [id]);
    if (!s) throw AppError.notFound('Sale', id);
    if (s.status === 'cart' || s.status === 'abandoned')
      throw AppError.rule('POS_SALE_NOT_COMPLETED', 'A receipt exists only for a completed sale');
    const loc = (await this.org.location(s.location_id)) as LocationInfo & {
      name: string;
      city: string | null;
    };
    const le = (await this.org.legalEntity(loc.legalEntityId)) as unknown as { name: string; code: string };
    const regs = (await this.org.listTaxRegistrations(loc.legalEntityId)) as {
      id: string;
      registrationNo: string;
      stateCode: string | null;
    }[];
    const gst = regs.find((r) => r.id === loc.taxRegistrationId);
    const v = await this.view(id);
    const lines = (v.lines as Record<string, unknown>[]).map((l) => {
      const split = splitGst(String(l.taxAmount));
      return {
        skuCode: l.skuCode,
        description: [l.styleName, l.colourName, l.sizeCode].filter(Boolean).join(' / '),
        hsnCode: l.hsnCode,
        qty: l.qty,
        unitPrice: l.unitPrice,
        mrp: l.mrp,
        taxRatePct: l.taxRatePct,
        taxableAmount: l.taxableAmount,
        cgst: fx(split.cgst),
        sgst: fx(split.sgst),
        lineNet: l.lineNet,
        returned: Number(l.qty) < 0,
        inspectionOutcome: l.inspectionOutcome,
      };
    });
    const tax = splitGst(s.tax_amount);
    let member: Record<string, unknown> | null = null;
    let customer: unknown = null;
    if (s.customer_id) {
      const sum = await this.loyalty.summary(s.customer_id);
      customer = sum.customer;
      if (sum.membership) {
        const rule = await this.loyalty.currentRule();
        member = {
          memberNo: sum.membership.memberNo,
          tier: sum.membership.tierName,
          // [ASM §10.9] Earned points show as pending at the base rate; CRM applies tier multipliers when it earns.
          pointsEarnedPending:
            s.status === 'completed'
              ? Decimal.of(s.points_eligible_amount).mul(rule.earn_points_per_inr).floor(0).toNumber()
              : 0,
          pointsBalance: sum.points?.points ?? 0,
        };
      }
    }
    const docType =
      s.invoice_no && s.credit_note_no
        ? 'TAX INVOICE / CREDIT NOTE'
        : s.invoice_no
          ? 'TAX INVOICE'
          : 'CREDIT NOTE';
    return {
      title: docType,
      duplicate,
      cancelled: s.status === 'voided',
      seller: {
        legalName: le.name,
        gstin: gst?.registrationNo ?? null,
        stateCode: gst?.stateCode ?? null,
        store: loc.name,
        storeCode: loc.code,
        city: loc.city,
      },
      invoiceNo: s.invoice_no,
      creditNoteNo: s.credit_note_no,
      originalInvoiceNo: s.original_sale_id
        ? ((
            await this.db.one<{ invoice_no: string | null }>(
              `SELECT invoice_no FROM pos.sale WHERE id = $1`,
              [s.original_sale_id],
            )
          )?.invoice_no ?? null)
        : null,
      saleNo: s.sale_no,
      date: s.completed_at?.toISOString() ?? null,
      placeOfSupply: gst?.stateCode ?? null,
      customer,
      lines,
      totals: {
        gross: s.gross_amount,
        taxable: fx(Decimal.sum(lines.map((l) => String(l.taxableAmount)))),
        cgst: fx(tax.cgst),
        sgst: fx(tax.sgst),
        rounding: s.rounding_amount,
        net: s.net_amount,
        payable: s.payable_amount,
        refundToStoreCredit: s.refund_amount,
      },
      tenders: (v.payments as Record<string, unknown>[])
        .filter((p) => p.status === 'approved' || (s.status === 'voided' && p.status === 'voided'))
        .map((p) => ({
          tenderType: p.tenderType,
          amount: p.amount,
          tendered: p.tenderedAmount,
          change: p.changeAmount,
          reference: p.terminalTxnRef,
          cardLast4: p.cardLast4,
          points: p.points,
        })),
      member,
    };
  }

  async getReceipt(id: string) {
    await this.load(id, 'pos.sale.view');
    return this.receipt(id, false);
  }

  /** Reprint: marked DUPLICATE and audited (§10.9). */
  async reprint(id: string) {
    return this.db.tx(async () => {
      const s = await this.load(id, 'pos.receipt.reprint', true);
      const out = await this.receipt(id, true);
      await updateRow(this.db, 'pos.sale', id, { reprintCount: s.reprint_count + 1 });
      await this.audit.record({
        action: 'update',
        subjectType: 'pos.sale',
        subjectId: id,
        after: { reprint: s.reprint_count + 1, duplicate: true },
      });
      return out;
    });
  }

  async sendReceipt(id: string, v: z.infer<typeof S.SendReceiptIn>) {
    return this.db.tx(async () => {
      const s = await this.load(id, 'pos.receipt.reprint', true);
      if (s.status !== 'completed')
        throw AppError.rule('POS_SALE_NOT_COMPLETED', `Sale ${s.sale_no} is ${s.status}`);
      if (!s.customer_id)
        throw AppError.rule(
          'POS_RECEIPT_RECIPIENT_REQUIRED',
          'A digital receipt needs the customer attached',
        );
      const loc = (await this.org.location(s.location_id)) as LocationInfo & { name: string };
      const msg = await this.sendReceiptInternal(s, v.channel, loc);
      await this.audit.record({
        action: 'update',
        subjectType: 'pos.sale',
        subjectId: id,
        after: { receiptSent: v.channel },
      });
      return msg;
    });
  }

  private async sendReceiptInternal(s: SaleRow, channel: string, loc: LocationInfo & { name: string }) {
    const c = await this.customers.contact(s.customer_id!);
    const recipient = channel === 'email' ? c.email : c.phone;
    if (!recipient)
      throw AppError.rule(
        'POS_RECEIPT_RECIPIENT_MISSING',
        `The customer has no ${channel === 'email' ? 'e-mail' : 'phone'}`,
      );
    return this.messaging.send({
      templateCode: 'POS_RECEIPT',
      channel: channel as 'whatsapp' | 'email',
      recipient,
      customerId: s.customer_id,
      variables: {
        store: loc.name,
        docType: s.invoice_no ? 'Invoice' : 'Credit note',
        docNo: s.invoice_no ?? s.credit_note_no ?? s.sale_no,
        date: s.business_date,
        amount: s.invoice_no ? s.payable_amount : s.refund_amount,
        saleNo: s.sale_no,
      },
      relatedType: 'pos.sale',
      relatedId: s.id,
    });
  }

  /** Find the original sale for a return: receipt barcode (sale no), invoice no or phone (§6.10 step 1). */
  async lookup(q: z.infer<typeof S.LookupQuery>) {
    const f = await this.access.scopeFilter('pos.sale.view');
    const p: unknown[] = [];
    const where = [
      `s.status = 'completed'`,
      `s.sale_type <> 'return'`,
      scopeSql(f, '(SELECT legal_entity_id FROM org.location WHERE id = s.location_id)', 's.location_id', p),
    ];
    if (q.receipt) where.push(`s.sale_no = $${p.push(q.receipt)}`);
    if (q.invoice) where.push(`s.invoice_no = $${p.push(q.invoice)}`);
    if (q.locationId) where.push(`s.location_id = $${p.push(q.locationId)}`);
    if (q.phone) {
      const c = await this.customers.findByPhone(q.phone);
      if (!c) return [];
      where.push(`s.customer_id = $${p.push(c.id)}`);
    }
    const rows = await this.db.query<{ id: string }>(
      `SELECT s.id FROM pos.sale s WHERE ${where.join(' AND ')} ORDER BY s.completed_at DESC LIMIT 20`,
      p,
    );
    const out = [];
    for (const r of rows) {
      const v = await this.view(r.id);
      const lines = [];
      for (const l of v.lines as Record<string, unknown>[]) {
        if (Number(l.qty) <= 0) continue;
        lines.push({ ...l, returnableQty: Number(l.qty) - (await this.returnedQty(String(l.id), r.id)) });
      }
      out.push({ ...v, lines });
    }
    return out;
  }

  async list(q: z.infer<typeof S.SaleListQuery>) {
    const f = await this.access.scopeFilter('pos.sale.view');
    const p: unknown[] = [];
    const where = [
      scopeSql(f, '(SELECT legal_entity_id FROM org.location WHERE id = s.location_id)', 's.location_id', p),
    ];
    if (q.sessionId) where.push(`s.session_id = $${p.push(q.sessionId)}`);
    if (q.locationId) where.push(`s.location_id = $${p.push(q.locationId)}`);
    if (q.status) where.push(`s.status = $${p.push(q.status)}`);
    p.push(q.limit);
    return toApiAll(
      await this.db.query(
        `SELECT s.* FROM pos.sale s WHERE ${where.join(' AND ')} ORDER BY s.created_at DESC LIMIT $${p.length}`,
        p,
      ),
    );
  }
}
