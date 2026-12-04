import { Inject, Injectable } from '@nestjs/common';
import { Db } from '../../platform/db/db.js';
import { AppError } from '../../platform/errors/app-error.js';
import { TaxConfigService } from '../fin/index.js';
import { PriceService, type PriceQuote } from './price.service.js';

export interface SellableSku extends PriceQuote {
  skuCode: string;
  hsnCodeId: string;
  taxRatePct: string;
  cessPct: string;
}

/**
 * Selling rule (spec §4.2 rules): a SKU can be sold only if the style is active, the SKU is active, a retail price
 * exists for the moment of sale, and an HSN code and tax rule resolve.
 */
@Injectable()
export class SellabilityService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(PriceService) private readonly prices: PriceService,
    @Inject(TaxConfigService) private readonly tax: TaxConfigService,
  ) {}

  async assertSellable(
    skuId: string,
    at: Date = new Date(),
    opts: { member?: boolean } = {},
  ): Promise<SellableSku> {
    const s = await this.db.one<{
      sku_code: string;
      sku_status: string;
      style_status: string;
      hsn_code_id: string | null;
    }>(
      `SELECT k.sku_code, k.status AS sku_status, s.status AS style_status, s.hsn_code_id
       FROM pim.sku k JOIN pim.style_colour x ON x.id = k.style_colour_id JOIN pim.style s ON s.id = x.style_id WHERE k.id = $1`,
      [skuId],
    );
    if (!s) throw AppError.notFound('SKU', skuId);
    if (s.style_status !== 'active')
      throw AppError.rule('PIM_STYLE_NOT_ACTIVE', `${s.sku_code}: style is ${s.style_status}`);
    if (s.sku_status !== 'active')
      throw AppError.rule('PIM_SKU_NOT_ACTIVE', `${s.sku_code}: SKU is ${s.sku_status}`);
    if (!s.hsn_code_id) throw AppError.rule('PIM_HSN_REQUIRED', `${s.sku_code}: no HSN code`);
    const quote = await this.prices.priceFor(skuId, at, opts);
    if (!quote) throw AppError.rule('PIM_NO_PRICE', `${s.sku_code}: no retail price in force`);
    const day = new Date(at.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);
    const rate = quote.pricesIncludeTax
      ? await this.tax.rateForInclusivePrice(s.hsn_code_id, quote.price, day)
      : await this.tax.rateFor(s.hsn_code_id, quote.price, day);
    return {
      ...quote,
      skuCode: s.sku_code,
      hsnCodeId: s.hsn_code_id,
      taxRatePct: rate.ratePct.toFixed(4),
      cessPct: rate.cessPct.toFixed(4),
    };
  }
}
