import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AppError } from '../../platform/errors/app-error.js';
import { StockService } from '../inv/index.js';
import { StyleService } from '../pim/index.js';
import type * as S from './rpl.schemas.js';

interface SkuInfo {
  id: string;
  skuCode: string;
  styleId: string;
  styleCode: string;
  styleName: string;
  sizeCode: string;
  colourCode: string;
  categoryId: string;
}

/**
 * Similar-item suggestion (spec §4.10 (b), §8.2 `GET /similar-items?sku=&location=`, DQ 9.12), used by POS and online
 * when a SKU is unavailable. [ASM OD-47] Similar = the curated "similar style" links in PIM first (in their rank
 * order), then the fallback rule: same category, same size. Only items with free stock somewhere are suggested;
 * stock at the asking location comes first.
 */
@Injectable()
export class SimilarItemService {
  constructor(
    @Inject(StyleService) private readonly styles: StyleService,
    @Inject(StockService) private readonly stock: StockService,
  ) {}

  async suggest(q: z.infer<typeof S.SimilarQuery>) {
    const [sku] = (await this.styles.skuInfo([q.sku])) as unknown as SkuInfo[];
    if (!sku) throw AppError.notFound('SKU', q.sku);
    const candidates = new Map<string, { basis: 'curated' | 'category_size'; order: number }>();
    const curated = (await this.styles.similar(sku.styleId)) as { id: string; rank: number }[];
    let order = 0;
    for (const s of curated) {
      const st = (await this.styles.get(s.id)) as unknown as {
        skus: { id: string; sizeCode: string; status: string }[];
      };
      for (const k of st.skus)
        if (k.sizeCode === sku.sizeCode && k.status === 'active' && !candidates.has(k.id))
          candidates.set(k.id, { basis: 'curated', order: order++ });
    }
    for (const k of await this.styles.skusByCategoryAndSize(sku.categoryId, sku.sizeCode))
      if (k.styleId !== sku.styleId && !candidates.has(k.id))
        candidates.set(k.id, { basis: 'category_size', order: order++ });

    const ids = [q.sku, ...candidates.keys()];
    const pos = await this.stock.positions(ids);
    const freeAt = (id: string, loc?: string) =>
      pos
        .filter((p) => p.skuId === id && (!loc || p.locationId === loc))
        .reduce((s, p) => s + Math.max(0, p.free), 0);
    const info = (await this.styles.skuInfo([...candidates.keys()])) as unknown as SkuInfo[];
    const suggestions = [...candidates]
      .map(([id, c]) => {
        const i = info.find((x) => x.id === id);
        return {
          skuId: id,
          skuCode: i?.skuCode,
          styleId: i?.styleId,
          styleCode: i?.styleCode,
          styleName: i?.styleName,
          colourCode: i?.colourCode,
          sizeCode: i?.sizeCode,
          basis: c.basis,
          order: c.order,
          freeAtLocation: q.location ? freeAt(id, q.location) : null,
          freeInGroup: freeAt(id),
        };
      })
      .filter((s) => s.freeInGroup > 0)
      .sort(
        (a, b) =>
          (a.basis === b.basis ? 0 : a.basis === 'curated' ? -1 : 1) ||
          Number((b.freeAtLocation ?? 0) > 0) - Number((a.freeAtLocation ?? 0) > 0) ||
          a.order - b.order,
      )
      .slice(0, q.limit)
      .map(({ order: _o, ...s }) => s);
    return {
      sku: {
        skuId: sku.id,
        skuCode: sku.skuCode,
        styleCode: sku.styleCode,
        sizeCode: sku.sizeCode,
        freeAtLocation: q.location ? freeAt(sku.id, q.location) : null,
        freeInGroup: freeAt(sku.id),
      },
      suggestions,
    };
  }
}
