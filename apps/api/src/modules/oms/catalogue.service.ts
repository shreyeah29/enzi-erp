import { randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { Decimal } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { Db } from '../../platform/db/db.js';
import { insertRow, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { LoyaltyService } from '../crm/index.js';
import { StockService } from '../inv/index.js';
import { PriceService, SellabilityService, StyleService } from '../pim/index.js';
import type * as S from './oms.schemas.js';
import { shippingCharge } from './oms-rules.js';

interface CartRow {
  id: string;
  cart_token: string;
  customer_id: string | null;
  lines: { skuId: string; qty: number }[];
  expires_at: Date;
  status: 'open' | 'checked_out' | 'expired';
}

export interface PricedLine {
  skuId: string;
  skuCode: string;
  styleColourId: string;
  qty: number;
  unitPrice: string;
  mrp: string | null;
  taxRatePct: string;
  lineTotal: string;
  priceListItemId: string;
  available: number;
  inStock: boolean;
}

/**
 * Commerce catalogue and cart (spec §4.12 (b), §8.2 `/commerce/catalogue`, `/availability`, `/cart`). Prices are the
 * PIM price in force (member list for a signed-in member, AC-05); availability is INV's online availability after
 * the safety buffer (AC-34). A cart is never a reservation: stock is locked only at payment capture (DQ 7.3).
 */
@Injectable()
export class CatalogueService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(StyleService) private readonly styles: StyleService,
    @Inject(PriceService) private readonly prices: PriceService,
    @Inject(SellabilityService) private readonly sellability: SellabilityService,
    @Inject(StockService) private readonly stock: StockService,
    @Inject(LoyaltyService) private readonly loyalty: LoyaltyService,
  ) {}

  async setting<T>(key: string, fallback: T): Promise<T> {
    const r = await this.db.one<{ value: T }>(`SELECT value FROM om.setting WHERE key = $1`, [key]);
    return r?.value ?? fallback;
  }

  isMember(customerId: string | null) {
    return customerId ? this.loyalty.isMember(customerId) : Promise.resolve(false);
  }

  // ---------- catalogue ----------
  async availability(skuIds: string[]) {
    return (await this.stock.availableToSell(skuIds)).map((a) => ({
      skuId: a.skuId,
      available: a.available,
      inStock: a.available > 0,
    }));
  }

  private async styleView(styleId: string, member: boolean) {
    const s = (await this.styles.get(styleId)) as unknown as {
      id: string;
      styleCode: string;
      name: string;
      description: string | null;
      gender: string;
      categoryCode: string;
      colours: { id: string; code: string; colourCode: string; colourName: string; status: string }[];
      skus: { id: string; skuCode: string; sizeCode: string; styleColourId: string; status: string }[];
      technologies: { code: string; name: string }[];
    };
    const skus = s.skus.filter((k) => k.status === 'active');
    const avail = new Map((await this.stock.availableToSell(skus.map((k) => k.id))).map((a) => [a.skuId, a]));
    const now = new Date();
    const priced = await Promise.all(
      skus.map(async (k) => {
        const q = await this.prices.priceFor(k.id, now, { member });
        const a = avail.get(k.id)?.available ?? 0;
        return {
          skuId: k.id,
          skuCode: k.skuCode,
          sizeCode: k.sizeCode,
          styleColourId: k.styleColourId,
          price: q?.price ?? null,
          mrp: q?.mrp ?? null,
          priceList: q?.priceList ?? null,
          available: a,
          inStock: a > 0 && !!q,
        };
      }),
    );
    return {
      styleCode: s.styleCode,
      name: s.name,
      description: s.description,
      gender: s.gender,
      category: s.categoryCode,
      comfortTech: s.technologies.map((t) => ({ code: t.code, name: t.name })),
      memberPriced: member,
      colourways: s.colours.map((c) => ({
        styleColourId: c.id,
        code: c.code,
        colourCode: c.colourCode,
        colourName: c.colourName,
        sizes: priced.filter((p) => p.styleColourId === c.id),
      })),
    };
  }

  async listStyles(q: z.infer<typeof S.CatalogueQuery>, customerId: string | null) {
    const member = await this.isMember(customerId);
    const rows = (await this.styles.list({ search: q.search, status: 'active', limit: q.limit })) as {
      id: string;
    }[];
    return Promise.all(rows.map((r) => this.styleView(r.id, member)));
  }

  async style(code: string, customerId: string | null) {
    const rows = (await this.styles.list({ search: code.toUpperCase(), status: 'active', limit: 20 })) as {
      id: string;
      styleCode: string;
    }[];
    const s = rows.find((r) => r.styleCode === code.toUpperCase());
    if (!s) throw AppError.notFound('Style', code);
    return this.styleView(s.id, await this.isMember(customerId));
  }

  // ---------- pricing ----------
  /** Price, tax rate and availability of cart lines; unsellable SKUs throw the PIM rule (PIM_NO_PRICE, ...). */
  async priceLines(lines: { skuId: string; qty: number }[], member: boolean): Promise<PricedLine[]> {
    if (!lines.length) return [];
    const info = (await this.styles.skuInfo(lines.map((l) => l.skuId))) as {
      id: string;
      styleColourId: string;
    }[];
    const avail = new Map(
      (await this.stock.availableToSell(lines.map((l) => l.skuId))).map((a) => [a.skuId, a.available]),
    );
    const out: PricedLine[] = [];
    for (const l of lines) {
      const sc = info.find((i) => i.id === l.skuId);
      if (!sc) throw AppError.notFound('SKU', l.skuId);
      const q = await this.sellability.assertSellable(l.skuId, new Date(), { member });
      const a = avail.get(l.skuId) ?? 0;
      out.push({
        skuId: l.skuId,
        skuCode: q.skuCode,
        styleColourId: sc.styleColourId,
        qty: l.qty,
        unitPrice: q.price,
        mrp: q.mrp,
        // [ASM OD-30] Online prices are tax-inclusive like retail; tax is the GST included in the price.
        taxRatePct: q.taxRatePct,
        lineTotal: Decimal.of(q.price).mul(l.qty).toFixed(2),
        priceListItemId: q.priceListItemId,
        available: a,
        inStock: a >= l.qty,
      });
    }
    return out;
  }

  async shippingFor(itemsTotal: Decimal): Promise<Decimal> {
    const bands = await this.db.query<{ below: string; charge: string }>(
      `SELECT order_value_below AS below, charge FROM om.shipping_charge_rule WHERE active`,
    );
    return shippingCharge(itemsTotal, bands); // [ASM OD-21] free unless a band is configured
  }

  // ---------- cart ----------
  async cartRow(token: string, lock = false): Promise<CartRow> {
    const c = await this.db.one<CartRow>(
      `SELECT * FROM om.cart WHERE cart_token = $1${lock ? ' FOR UPDATE' : ''}`,
      [token],
    );
    if (!c || c.expires_at.getTime() < Date.now()) throw AppError.notFound('Cart', token.slice(0, 6));
    return c;
  }

  async cartView(c: CartRow) {
    const member = await this.isMember(c.customer_id);
    const lines = await this.priceLines(c.lines, member);
    const items = Decimal.sum(lines.map((l) => l.lineTotal));
    const ship = await this.shippingFor(items);
    return {
      cartToken: c.cart_token,
      status: c.status,
      expiresAt: c.expires_at.toISOString(),
      memberPriced: member,
      lines,
      itemsTotal: items.toFixed(2),
      shippingCharge: ship.toFixed(2),
      total: items.add(ship).toFixed(2),
      currency: 'INR',
    };
  }

  async createCart(v: z.infer<typeof S.CartIn>, customerId: string | null) {
    return this.db.tx(async () => {
      const ttl = Number(await this.setting('cart_ttl_hours', 72));
      const merged = new Map<string, number>();
      for (const l of v.lines) merged.set(l.skuId, (merged.get(l.skuId) ?? 0) + l.qty);
      const lines = [...merged].map(([skuId, qty]) => ({ skuId, qty }));
      await this.priceLines(lines, false); // every SKU must be sellable
      const row = await insertRow<CartRow>(this.db, 'om.cart', {
        cartToken: randomBytes(24).toString('base64url'),
        customerId,
        lines,
        expiresAt: new Date(Date.now() + ttl * 3_600_000),
      });
      return this.cartView(row);
    });
  }

  async getCart(token: string, customerId: string | null) {
    const c = await this.cartRow(token);
    if (c.customer_id && customerId && c.customer_id !== customerId) throw AppError.notFound('Cart');
    return this.cartView(c);
  }

  /** Set a line's quantity (0 removes it). */
  async setCartLine(token: string, v: z.infer<typeof S.CartLineIn>, customerId: string | null) {
    return this.db.tx(async () => {
      const c = await this.cartRow(token, true);
      if (c.status !== 'open') throw AppError.conflict('OMS_CART_CLOSED', `The cart is ${c.status}`);
      if (c.customer_id && customerId && c.customer_id !== customerId) throw AppError.notFound('Cart');
      if (v.qty > 0) await this.priceLines([{ skuId: v.skuId, qty: v.qty }], false);
      const lines = c.lines.filter((l) => l.skuId !== v.skuId);
      if (v.qty > 0) lines.push({ skuId: v.skuId, qty: v.qty });
      const row = await updateRow<CartRow>(this.db, 'om.cart', c.id, {
        lines,
        customerId: c.customer_id ?? customerId ?? undefined,
      });
      return this.cartView(row);
    });
  }

  async closeCart(id: string) {
    await updateRow(this.db, 'om.cart', id, { status: 'checked_out' });
  }
}
